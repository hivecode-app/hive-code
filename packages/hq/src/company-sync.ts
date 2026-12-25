// The company's checkout (COMPANY_HOME) follows its origin/main: hq reads the contract from it for every new shift, and
// nothing else moves it on a server set up with install.sh. Fast-forward only; what is in the way is told, never overwritten.
// Nodes need nothing here: each op there first moves their copy to this one's commit (workspace-cli.ts syncCompany).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ENGINE_ROOT } from '@company/shared';
import { orgDefaults } from './config.ts';
import type { Hq } from './hq.ts';
import { setupPending } from './onboarding.ts';

export const TOGGLE = 'company-sync';
export const EVERY_MS = 5 * 60_000;
/** Consecutive failed rounds before the manager hears about it (a network blip is not news). */
export const FAIL_NOTIFY_AFTER = 3;
/** The last commit hq checked, and loaded when the check passed. */
const CHECKED_META = 'company_sync.checked';

export type SyncState = 'off' | 'none' | 'current' | 'advanced' | 'blocked' | 'invalid';
/** `reason`: why it is none or blocked, or what the check said. `restart`: org.yaml values hq reads only when it starts. */
export interface SyncResult { state: SyncState; head: string | null; from?: string; reason?: string; restart?: boolean }

/** The contract's errors, or null when it is valid. Rejects when the check itself did not run: that says nothing of the contract. */
export type ContractCheck = (home: string) => Promise<string | null>;

export const runCheck = (home: string, script = join(ENGINE_ROOT, 'scripts', 'check-contract.mjs')): Promise<string | null> => new Promise((res, rej) => {
  execFile(process.execPath, [script, home], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, _out, stderr) => {
    if (!err) return res(null);
    // Warnings go to stderr too.
    const errors = stderr.split('\n').filter((l) => l.startsWith('error ')).map((l) => l.slice(6).trim());
    if (err.code === 1 && errors.length) res(errors.slice(0, 5).join('\n').slice(0, 1500));
    else rej(new Error(`company check did not run: ${(stderr.trim() || err.message).slice(0, 300)}`));
  });
});

export class CompanySync {
  private hq: Hq;
  check: ContractCheck;
  private org: string;
  private failures = 0;
  private running: Promise<SyncResult> | null = null;
  private queued: Promise<SyncResult> | null = null;
  private queuedForce = false;

  constructor(hq: Hq, check: ContractCheck = (home) => runCheck(home)) {
    this.hq = hq;
    this.check = check;
    this.org = JSON.stringify(orgDefaults(hq.cfg.companyDir));
  }

  /** One round at a time. A call during a round gets the next one, whose fetch starts after the call. */
  sync(force = false): Promise<SyncResult> {
    if (!this.running) {
      this.running = this.counted(force).finally(() => { this.running = null; });
      return this.running;
    }
    this.queuedForce ||= force;
    this.queued ??= this.running.catch(() => {}).then(() => {
      const f = this.queuedForce;
      this.queued = null; this.queuedForce = false;
      return this.sync(f);
    });
    return this.queued;
  }

  private async counted(force: boolean): Promise<SyncResult> {
    try {
      const r = await this.round(force);
      this.failures = 0;
      return r;
    } catch (e) {
      if (++this.failures === FAIL_NOTIFY_AFTER) this.tell(`failed-${this.hq.store.now()}`,
        `סנכרון החוזה של החברה (\`${this.hq.memoryFiles.repoDir}\`) נכשל ${FAIL_NOTIFY_AFTER} פעמים ברצף, וחוקים שמוזגו אולי לא מגיעים למשמרות חדשות. hq ממשיך לנסות. ${(e as Error).message}`);
      throw e;
    }
  }

  private async round(force: boolean): Promise<SyncResult> {
    const { store, cfg, memoryFiles } = this.hq;
    const home = memoryFiles.repoDir;
    if (!force && !store.toggle(TOGGLE)) return { state: 'off', head: null };
    if (resolve(home) === ENGINE_ROOT || !existsSync(join(home, '.git'))) return { state: 'none', head: null, reason: 'not a git checkout of its own' };
    if (setupPending(cfg.companyDir)) return { state: 'none', head: null, reason: 'setup is pending' };
    const git = async (...a: string[]) => (await memoryFiles.run('git', a, home)).trim();
    const from = await git('rev-parse', 'HEAD');
    if (!(await git('remote')).split('\n').includes('origin')) return { state: 'none', head: from, reason: 'no origin remote' };

    await memoryFiles.fetchFresh();
    // What a message is about: the last contract change, not the head, which the memory registries move all day (memory-registry.ts).
    const contract = (at: string) => git('log', '-1', '--format=%h', at, '--', 'company');
    const target = await git('rev-parse', 'refs/remotes/origin/main');
    const ancestor = (a: string, b: string) => git('merge-base', '--is-ancestor', a, b).then(() => true, () => false);

    let head = from;
    if (!(await ancestor(target, from))) {
      const blocked = await this.advance(git, from, target, ancestor);
      if (blocked) {
        this.tell(`${blocked.kind}-${from.slice(0, 9)}-${await contract(target)}`,
          [`main של החברה התקדם, והעותק ש-hq קורא ממנו (\`${home}\`) נשאר מאחור: ${blocked.what}`,
            'שום דבר לא נדרס. עד שזה ייפתר, משמרות חדשות נטענות עם החוזה הישן.', blocked.fix, 'אחרי התיקון: `company sync`.'].join('\n'));
        store.emit('company.sync_blocked', null, { head: from, target, kind: blocked.kind, reason: blocked.what });
        return { state: 'blocked', head: from, reason: blocked.what };
      }
      head = target;
      store.emit('company.synced', null, { from, to: head });
    }

    const moved = head !== from ? { from } : {};
    if (!force && store.getMeta(CHECKED_META) === head) return { state: 'current', head, ...moved };
    const errors = await this.check(home);
    if (errors) {
      store.setMeta(CHECKED_META, head);
      store.emit('company.check_failed', null, { head, errors });
      this.tell(`check-${await contract(head)}-${createHash('sha1').update(errors).digest('hex').slice(0, 8)}`, `החוזה ב-\`${home}\` עומד על \`${head.slice(0, 9)}\`, ו-\`company check\` נכשל עליו:\n${errors}\n`
        + 'הצוותים, האוטומציות והבדיקות ב-hq נשארו כמו שהיו, אבל משמרות חדשות כבר קוראות את החוקים והאמנות מהגרסה הזו, ועלייה מחדש של hq תטען גם את `org.yaml` שלה. מתקנים ב-PR לריפו החברה, ואחרי המיזוג hq בודק וטוען לבד.');
      return { state: 'invalid', head, ...moved, reason: errors };
    }
    this.hq.reloadContract();
    if (!cfg.codexLean) this.hq.scheduler.wakeNewLeads();
    store.setMeta(CHECKED_META, head);
    const org = JSON.stringify(orgDefaults(cfg.companyDir));
    const restart = org !== this.org;
    if (restart) this.tell(`restart-${await contract(head)}`, 'ב-`org.yaml` השתנה מי המנהל, ראש צוות הניטור או מי תושב (`resident`). את אלה hq קורא רק בעלייה: '
      + '`systemctl --user restart agent-company-hq`. המשמרות ממשיכות לרוץ.');
    return { state: head === from ? 'current' : 'advanced', head, ...moved, ...(restart ? { restart } : {}) };
  }

  /** Moves the checkout to `target`, or says what is in the way. */
  private async advance(git: (...a: string[]) => Promise<string>, from: string, target: string,
    ancestor: (a: string, b: string) => Promise<boolean>): Promise<{ kind: string; what: string; fix: string } | null> {
    const byHand = 'ה-guard חוסם עובדים מלהזיז את ה-checkout הזה, ולכן זה תיקון ידני בטרמינל של השרת.';
    const branch = await git('symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => '');
    if (branch !== 'main') return { kind: 'branch', what: `הוא על ${branch ? `הענף \`${branch}\`` : 'commit מנותק'} ולא על \`main\`.`, fix: byHand };
    if (!(await ancestor(from, target))) return { kind: 'diverged', what: 'יש בו commits שלא ב-`origin/main`.', fix: `להעביר אותם ל-PR. ${byHand}` };
    const dirty = (await git('status', '--porcelain', '--untracked-files=no')).split('\n').filter(Boolean);
    if (dirty.length) {
      return { kind: 'dirty', what: `יש בו שינויים מקומיים: ${dirty.slice(0, 5).map((l) => `\`${l.trim()}\``).join(', ')}${dirty.length > 5 ? ` ועוד ${dirty.length - 5}` : ''}.`,
        fix: 'לשמור אותם בצד עם `git stash push -m "<שם>"` באותה תיקייה, ומה שצריך להיכנס הולך ל-PR.' };
    }
    try { await git('merge', '--quiet', '--ff-only', '--no-autostash', '--no-overwrite-ignore', target); return null; }
    catch (e) { return { kind: 'refused', what: `git סירב: ${(e as Error).message}`, fix: 'אם זה קובץ שלא ב-git, מעבירים אותו למקום אחר.' }; }
  }

  private tell(key: string, body: string): void {
    this.hq.mailbox.tell({ msg_id: `company-sync-${key}`, from: 'hq', to: this.hq.cfg.managerId, kind: 'system', priority: 'next', body });
  }
}
