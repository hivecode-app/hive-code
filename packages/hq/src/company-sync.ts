// The company's checkout (COMPANY_HOME) follows its origin/main. hq reads the contract from it for every new shift, and
// nothing else moves it on a server set up with install.sh: a merged directive stayed out of every prompt (25/12/2026).
// Fast-forward only, right after a merge hq sees (`pr.merged`) and every few minutes for one it does not. Anything in the
// way (changes in the checkout, commits of its own, another branch) stops the move, and the manager hears what it is.
// A new commit is checked (check-contract.mjs) before hq loads org.yaml and the charters again, in process: no shift stops.
// Nodes need nothing here: each op there first moves their copy to this one's commit (workspace-cli.ts syncCompany).
// The switch is `company-sync` (store.ts); `company sync` asks for a round now, also with the switch off.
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
/** Consecutive failed fetches before the manager hears about it (a network blip is not news). */
export const FAIL_NOTIFY_AFTER = 3;
/** The last commit hq checked, and loaded when the check passed. */
const CHECKED_META = 'company_sync.checked';

export type SyncState = 'off' | 'none' | 'current' | 'advanced' | 'blocked' | 'invalid';
/** `reason`: why it is none or blocked, or what the check said. `restart`: org.yaml values hq reads only when it starts. */
export interface SyncResult { state: SyncState; head: string | null; from?: string; reason?: string; restart?: boolean }

/** The contract's errors, or null when it is valid. */
export type ContractCheck = (home: string) => Promise<string | null>;

export const runCheck: ContractCheck = (home) => new Promise((res) => {
  execFile(process.execPath, [join(ENGINE_ROOT, 'scripts', 'check-contract.mjs'), home], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, _out, stderr) => {
    if (!err) return res(null);
    // Warnings go to stderr too.
    const errors = stderr.split('\n').filter((l) => l.startsWith('error ')).map((l) => l.slice(6).trim());
    res((errors.length ? errors.slice(0, 5).join('\n') : stderr.trim() || err.message).slice(0, 1500));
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

  constructor(hq: Hq, check: ContractCheck = runCheck) {
    this.hq = hq;
    this.check = check;
    this.org = JSON.stringify(orgDefaults(hq.cfg.companyDir));
  }

  /** One round at a time. A call during a round gets the next one, whose fetch starts after the call. */
  sync(force = false): Promise<SyncResult> {
    if (!this.running) {
      this.running = this.round(force).finally(() => { this.running = null; });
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

  private async round(force: boolean): Promise<SyncResult> {
    const { store, cfg, memoryFiles } = this.hq;
    const home = memoryFiles.repoDir;
    if (!force && !store.toggle(TOGGLE)) return { state: 'off', head: null };
    if (resolve(home) === ENGINE_ROOT || !existsSync(join(home, '.git'))) return { state: 'none', head: null, reason: 'not a git checkout of its own' };
    if (setupPending(cfg.companyDir)) return { state: 'none', head: null, reason: 'setup is pending' };
    const git = async (...a: string[]) => (await memoryFiles.run('git', a, home)).trim();
    const from = await git('rev-parse', 'HEAD');
    if (!(await git('remote')).split('\n').includes('origin')) return { state: 'none', head: from, reason: 'no origin remote' };

    try { await memoryFiles.fetch(); this.failures = 0; }
    catch (e) {
      if (++this.failures === FAIL_NOTIFY_AFTER) this.tell(`fetch-${store.now()}`,
        `העותק של החוזה (\`${home}\`) לא מתעדכן: \`git fetch\` נכשל ${FAIL_NOTIFY_AFTER} פעמים ברצף, וחוקים שמוזגו לא מגיעים למשמרות חדשות. ${(e as Error).message}`);
      throw e;
    }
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
        + 'hq לא טען מחדש את `org.yaml` ואת האמנות. מתקנים ב-PR לריפו החברה, ואחרי המיזוג hq בודק וטוען לבד.');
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
