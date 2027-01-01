// The company's checkout (COMPANY_HOME) follows its origin/main: hq reads the contract from it for every new shift, and
// nothing else moves it on a server set up with install.sh. Fast-forward only; what is in the way is told, never overwritten.
// The check runs on the new commit in a copy of its own, and only then the checkout moves, under the deploy's lock: new shifts
// and a restart of hq read what is checked out, and a broken org.yaml there keeps hq from coming up at all.
// Nodes need nothing here: each op there first moves their copy to this one's commit (workspace-cli.ts syncCompany).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ENGINE_ROOT } from '@company/shared';
import type { Hq } from './hq.ts';
import { setupPending } from './onboarding.ts';
import { execFile } from './spawner.ts';

export const TOGGLE = 'company-sync';
export const EVERY_MS = 5 * 60_000;
/** Consecutive failed rounds before the manager hears about it (a network blip is not news). */
export const FAIL_NOTIFY_AFTER = 3;
/** A deploy that holds its lock this long is not news; longer, and a process it left behind may be holding it. */
export const BUSY_MS = 60 * 60_000;
/** The last commit hq checked where it is checked out, and loaded when the check passed. */
const CHECKED_META = 'company_sync.checked';
// Nothing moves the checkout in the middle of a deploy, which checks and installs from it. No lock file: no deploy.sh ever ran here
// (and macOS has no flock). 9>&-: what git leaves behind (gc) must not keep the lock.
const UNDER_LOCK = `if [ -e "$1" ] && command -v flock >/dev/null; then
  exec 9>"$1" || { echo "cannot open $1"; exit 0; }
  flock -n -E 75 9 || { [ $? = 75 ] && echo busy || echo "flock failed on $1"; exit 0; }
fi; shift; `;
// Only from where this round saw it ($1), on a clean main: the check takes seconds, and someone may have worked there meanwhile.
const AS_LEFT = `[ "$(git rev-parse HEAD)" = "$1" ] && [ "$(git symbolic-ref --quiet --short HEAD)" = main ] \\
  && [ -z "$(git status --porcelain --untracked-files=no)" ] || { echo changed; exit 0; }; `;
const MOVE = `${UNDER_LOCK}${AS_LEFT}git merge --quiet --ff-only --no-autostash --no-overwrite-ignore "$2" >/dev/null 9>&- || exit 1; echo ok`;
// --keep refuses rather than overwrite.
const BACK = `${UNDER_LOCK}${AS_LEFT}git reset --quiet --keep "$2" >/dev/null 9>&- || exit 1; echo ok`;

export type SyncState = 'off' | 'none' | 'current' | 'advanced' | 'blocked' | 'invalid';
/** `reason`: why it is none or blocked, or what the check said. */
export interface SyncResult { state: SyncState; head: string | null; from?: string; reason?: string }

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
  private failures = 0;
  private running: Promise<SyncResult> | null = null;
  private queued: Promise<SyncResult> | null = null;
  private queuedForce = false;
  /** The commit that failed the check, and what it said: not checked again every round. A restart looks again. */
  private refused: { sha: string; errors: string } | null = null;
  private busySince: number | null = null;

  constructor(hq: Hq, check: ContractCheck = (home) => runCheck(home)) {
    this.hq = hq;
    this.check = check;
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

    const busySince = this.busySince;
    this.busySince = null;
    let head = from;
    if (!(await ancestor(target, from))) {
      const blocked = await this.inTheWay(git, from, target, ancestor);
      if (blocked) return this.blocked(blocked, from, target, await contract(target));
      const errors = !force && this.refused?.sha === target ? this.refused.errors : await this.checkCommit(target);
      if (errors) {
        this.refused = { sha: target, errors };
        store.emit('company.check_failed', null, { head: from, target, errors });
        this.tell(`check-${await contract(target)}-${createHash('sha1').update(errors).digest('hex').slice(0, 8)}`, `\`company check\` נכשל על הגרסה החדשה של החוזה (\`${target.slice(0, 9)}\`), ולכן היא לא נכנסה:\n${errors}\n`
          + `\`${home}\` נשאר על \`${from.slice(0, 9)}\`, ו-hq ומשמרות חדשות ממשיכים איתה. מתקנים ב-PR לריפו החברה, ואחרי המיזוג hq בודק וטוען לבד.`);
        return { state: 'invalid', head: from, reason: errors };
      }
      this.refused = null;
      let moved: string;
      try { moved = await this.locked(MOVE, from, target); }
      catch (e) { return this.blocked({ kind: 'refused', what: `git סירב: ${(e as Error).message}`, fix: 'אם זה קובץ שלא ב-git, מעבירים אותו למקום אחר.' }, from, target, await contract(target)); }
      if (moved === 'busy') {
        this.busySince = busySince ?? store.now();
        if (store.now() - this.busySince >= BUSY_MS) throw new Error(`הנעילה של הפריסה (${this.lockFile}) תפוסה כבר יותר משעה. אם שום פריסה לא רצה, תהליך שנשאר ממנה מחזיק אותה.`);
        return { state: 'blocked', head: from, reason: 'a deploy is running: the next round tries again' };
      }
      // The next round sees what changed, and tells what is in the way.
      if (moved === 'changed') return { state: 'blocked', head: from, reason: 'the checkout changed during the check: the next round tries again' };
      if (moved !== 'ok') throw new Error(moved);
      head = target;
      try { this.hq.reloadContract({ live: true }); }
      catch (e) {
        // Each round tries this commit again: what failed may be this machine's, not the contract's.
        const back = await this.locked(BACK, target, from).catch((err: Error) => err.message);
        if (back !== 'ok') throw new Error(`${(e as Error).message} (\`${home}\` נשאר על \`${target.slice(0, 9)}\`, והפעלה מחדש של hq תטען אותה: ${back})`, { cause: e });
        // What ran before, also when only the first half of the load went in. The first error is the one to tell.
        try { this.hq.reloadContract({ live: true }); } catch { /* as above */ }
        throw e;
      }
      store.setMeta(CHECKED_META, head);
      store.emit('company.synced', null, { from, to: head });
      return { state: 'advanced', head, from };
    }

    // Already here (a deploy moved it, or a person): what is checked out is checked where it is.
    if (!force && store.getMeta(CHECKED_META) === head) return { state: 'current', head };
    const errors = await this.check(home);
    if (errors) {
      store.setMeta(CHECKED_META, head);
      store.emit('company.check_failed', null, { head, errors });
      this.tell(`check-${await contract(head)}-${createHash('sha1').update(errors).digest('hex').slice(0, 8)}`, `החוזה ב-\`${home}\` עומד על \`${head.slice(0, 9)}\`, ו-\`company check\` נכשל עליו:\n${errors}\n`
        + 'הצוותים, האוטומציות והבדיקות ב-hq נשארו כמו שהיו, אבל משמרות חדשות כבר קוראות את החוקים והאמנות מהגרסה הזו, ועלייה מחדש של hq תטען גם את `org.yaml` שלה. מתקנים ב-PR לריפו החברה, ואחרי המיזוג hq בודק וטוען לבד.');
      return { state: 'invalid', head, reason: errors };
    }
    this.hq.reloadContract({ live: true });
    store.setMeta(CHECKED_META, head);
    return { state: 'current', head };
  }

  private blocked(b: { kind: string; what: string; fix: string }, from: string, target: string, contract: string): SyncResult {
    this.tell(`${b.kind}-${from.slice(0, 9)}-${contract}`,
      [`main של החברה התקדם, והעותק ש-hq קורא ממנו (\`${this.hq.memoryFiles.repoDir}\`) נשאר מאחור: ${b.what}`,
        'שום דבר לא נדרס. עד שזה ייפתר, משמרות חדשות נטענות עם החוזה הישן.', b.fix, 'אחרי התיקון: `company sync`.'].join('\n'));
    this.hq.store.emit('company.sync_blocked', null, { head: from, target, kind: b.kind, reason: b.what });
    return { state: 'blocked', head: from, reason: b.what };
  }

  private get lockFile(): string { return join(this.hq.cfg.stateDir, 'deploy', 'lock'); }
  private async locked(script: string, ...args: string[]): Promise<string> {
    return (await this.hq.memoryFiles.run('bash', ['-c', script, 'bash', this.lockFile, ...args], this.hq.memoryFiles.repoDir)).trim();
  }

  /** The contract's errors in a commit, from a copy of it: nothing is checked out before it passes. */
  private async checkCommit(sha: string): Promise<string | null> {
    const { run, repoDir } = this.hq.memoryFiles;
    const dir = mkdtempSync(join(tmpdir(), 'company-check-'));
    try {
      await run('bash', ['-c', 'set -o pipefail; git archive "$1" | tar -x -C "$2"', 'bash', sha, dir], repoDir);
      // The machine's own part, what git does not hold of it (install.sh): the contract may link to it. A file the commit removes is not brought back.
      const own = existsSync(join(dir, 'company')) ? await run('git', ['ls-files', '--others', '--directory', '-z', '--', 'company/local'], repoDir) : '';
      for (const path of own.split('\0').map((l) => l.replace(/\/$/, '')).filter(Boolean)) {
        if (existsSync(join(dir, path))) continue;
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        symlinkSync(join(repoDir, path), join(dir, path));
      }
      // An error may name a path in the copy. It is told once, so it reads the same every time: as in the checkout.
      return (await this.check(dir))?.replaceAll(dir, repoDir) ?? null;
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  /** What keeps the checkout from moving to `target`, or null. */
  private async inTheWay(git: (...a: string[]) => Promise<string>, from: string, target: string,
    ancestor: (a: string, b: string) => Promise<boolean>): Promise<{ kind: string; what: string; fix: string } | null> {
    const byHand = 'ה-guard חוסם עובדים מלהזיז את ה-checkout הזה, ולכן זה תיקון ידני בטרמינל של השרת.';
    const branch = await git('symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => '');
    if (branch !== 'main') return { kind: 'branch', what: `הוא על ${branch ? `הענף \`${branch}\`` : 'commit מנותק'} ולא על \`main\`.`, fix: byHand };
    if (!(await ancestor(from, target))) return { kind: 'diverged', what: 'יש בו commits שלא ב-`origin/main`.', fix: `להעביר אותם ל-PR. ${byHand}` };
    const dirty = (await git('status', '--porcelain', '--untracked-files=no')).split('\n').filter(Boolean);
    if (!dirty.length) return null;
    return { kind: 'dirty', what: `יש בו שינויים מקומיים: ${dirty.slice(0, 5).map((l) => `\`${l.trim()}\``).join(', ')}${dirty.length > 5 ? ` ועוד ${dirty.length - 5}` : ''}.`,
      fix: 'לשמור אותם בצד עם `git stash push -m "<שם>"` באותה תיקייה, ומה שצריך להיכנס הולך ל-PR.' };
  }

  private tell(key: string, body: string): void {
    this.hq.mailbox.tell({ msg_id: `company-sync-${key}`, from: 'hq', to: this.hq.cfg.managerId, kind: 'system', priority: 'next', body });
  }
}
