// Task 3645: a merged contract (charters, org.yaml, dossiers, skills, memory) takes effect within minutes, not with the
// next deploy of hq. On 22/12 the monitoring of two live services waited hours for a deploy that had nothing to do with it.
//
// Every EVERY_MS: fetch origin/main of COMPANY_HOME; when it moved, run check:contract on that commit in a temp copy, and
// only then fast-forward the checkout and load it (Hq.reloadContract). A commit that fails is not checked out at all: hq
// stays on the one it has and the automation's owner hears once per fault, not once per commit on top of it. A load that
// throws after the checkout moved puts the checkout back, as a failed deploy does, so a restart never comes up on it.
// Never anything but a fast-forward, never over a local change.
//
// What does not load here (DEPLOY_ONLY): the probe kinds and the machine's own steps (company/local), whose tests run in
// the deploy, and hq.config.json, which the deploy installs. Their files move in the checkout with the rest, so hq and
// drift-check read them from the copy the last deploy installed (scripts/lib/company-installed.sh) and not from the
// checkout: a crash and restart in between never runs a module no deploy tested. No such copy (another kind of install,
// or before the first deploy with it): nothing moves here, and the contract waits for the deploy as before.
//
// LOADED_FILE says which commit hq loaded and <stateDir>/deploy/company.sha which one the deploy installed: the two
// company parts in the `live:` of agent-company's charter, so "מחכה לפריסה" clears only by what really took effect.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE_ROOT } from '@company/shared';
import type { Hq } from './hq.ts';
import { execRun, type Run } from './memory-files.ts';
import { execFile } from './spawner.ts';

export const AUTOMATION = 'contract-reload';
export const EVERY_MS = 2 * 60_000;
/** Paths of the company that only a deploy puts into effect. The same list in scripts/lib/company-installed.sh. */
export const DEPLOY_ONLY = ['company/local', 'company/hq.config.json'];
/** In the state dir: the commit whose contract hq runs. */
export const LOADED_FILE = 'company-loaded.sha';
const REFUSED_META = 'contract_reload.refused';
const CHECKER = join(ENGINE_ROOT, 'scripts', 'check-contract.mjs');
/** How many of the checker's errors the message quotes. */
const SHOWN = 5;
/** The deploy's lock held this long (a deploy with its checks and builds is under it) is told. */
export const BUSY_TOLD_MS = 60 * 60_000;

/** The copy of DEPLOY_ONLY the last deploy installed. */
export const installedDir = (stateDir: string): string => join(stateDir, 'deploy', 'company-installed');
/** Where the company's probe kinds load from: the installed copy, or the company itself when there is none. */
export const probeKindsDir = (stateDir: string, companyDir: string): string =>
  join(existsSync(installedDir(stateDir)) ? join(installedDir(stateDir), 'company') : companyDir, 'local', 'hq-probes');

/** The contract's errors in the tree at `dir`, or [] when it is valid. Throws when the check itself did not run. */
export const checkTree = (dir: string): Promise<string[]> => new Promise((res, rej) => {
  execFile(process.execPath, [CHECKER, dir], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (e, _out, stderr) => {
    if (!e) return res([]);
    const errors = String(stderr).split('\n').filter((l) => l.startsWith('error ')).map((l) => l.slice(6));
    return errors.length ? res(errors) : rej(new Error(`check:contract did not run: ${(String(stderr) || e.message).trim().slice(0, 300)}`));
  });
});

// Under the deploy's own lock: the checkout never moves in the middle of a deploy. 9>&- : a `gc --auto` that git leaves
// behind must not keep holding it.
const LOCKED = 'exec 9>"$1" || exit 1; shift; flock -n 9 || { echo busy; exit 0; }; git "$@" >/dev/null 9>&- || exit 1; echo ok';

export class ContractReload {
  private hq: Hq;
  run: Run = execRun;
  check: (dir: string) => Promise<string[]> = checkTree;
  /** The commit whose contract hq runs; null when COMPANY_HOME is not a git checkout. */
  loaded: string | null = null;
  /** A commit already found bad: not checked again every round (a restart looks again). */
  private bad: string | null = null;
  private stuck: string | null = null;
  private busySince: number | null = null;
  constructor(hq: Hq) { this.hq = hq; }

  private get home(): string { return this.hq.cfg.companyHome; }
  private get deployDir(): string { return join(this.hq.cfg.stateDir, 'deploy'); }
  private async git(...a: string[]): Promise<string> { return (await this.run('git', a, this.home)).trim(); }

  /** The identity whose org.yaml automations hold `contract-reload`; null = no such automation. */
  owner(): string | null {
    const r = this.hq.store.db.prepare('SELECT key FROM toggles WHERE key LIKE ? ORDER BY key LIMIT 1').get(`%/${AUTOMATION}`) as { key: string } | undefined;
    return r ? r.key.slice(0, -(AUTOMATION.length + 1)) : null;
  }

  /** hq just loaded what is checked out (its start). */
  async started(): Promise<void> { this.setLoaded(await this.git('rev-parse', 'HEAD').catch(() => null)); }

  private setLoaded(sha: string | null): void {
    this.loaded = sha;
    const file = join(this.hq.cfg.stateDir, LOADED_FILE);
    if (!sha) { rmSync(file, { force: true }); return; }
    writeFileSync(`${file}.new`, `${sha}\n`);
    renameSync(`${file}.new`, file);
  }

  /** The commit whose DEPLOY_ONLY the last deploy installed; null = no such copy here. */
  private installed(): string | null {
    if (!existsSync(installedDir(this.hq.cfg.stateDir))) return null;
    try { return readFileSync(join(this.deployDir, 'company.sha'), 'utf8').trim() || null; } catch { return null; }
  }

  async sweep(): Promise<void> {
    const owner = this.owner();
    if (!owner || !this.hq.store.toggle(`${owner}/${AUTOMATION}`)) return;
    const installed = this.installed();
    if (!installed) return;
    await this.hq.memoryFiles.fetch();
    const target = await this.git('rev-parse', 'origin/main');
    const head = await this.git('rev-parse', 'HEAD');
    if (target === head && target === this.loaded) { this.hq.store.setMeta(REFUSED_META, ''); return; }
    if (target === this.bad) return;

    const stuck = await this.checkoutProblem(target);
    // The second round in a row: a deploy or a person in the middle of something is not a fault.
    const again = stuck && this.stuck === stuck.key;
    this.stuck = stuck?.key ?? null;
    if (stuck) { if (again) this.refuse(owner, target, stuck.key, stuck.why); return; }
    const errors = await this.checkCommit(target);
    if (errors.length) {
      this.bad = target;
      return this.refuse(owner, target, errors.join('\n'), ['`check:contract` נכשל:', ...errors.slice(0, SHOWN).map((e) => `- ${e}`),
        ...(errors.length > SHOWN ? [`- ועוד ${errors.length - SHOWN}`] : []), 'הבדיקה היא של המנוע שרץ: אמנה שצריכה בדיקה חדשה יותר נטענת רק אחרי פריסה של hq.'].join('\n'));
    }

    // Memory alone (most commits here) needs no reload: it is read from the disk on every use.
    const changed = !this.loaded || !!(await this.git('diff', '--name-only', this.loaded, target, '--', 'company'));
    if (!(await this.locked('merge', '--quiet', '--ff-only', target))) {  // a deploy is running: the next round
      this.busySince ??= this.hq.store.now();
      if (this.hq.store.now() - this.busySince < BUSY_TOLD_MS) return;
      return this.refuse(owner, target, 'lock', `הנעילה של הפריסה (${join(this.deployDir, 'lock')}) תפוסה כבר יותר משעה. אם שום פריסה לא רצה, תהליך שנשאר ממנה מחזיק אותה.`);
    }
    this.busySince = null;
    try { if (changed) this.hq.reloadContract({ live: true }); }
    catch (e) {
      this.bad = target;
      const back = await this.locked('reset', '--quiet', '--keep', this.loaded ?? head).catch(() => false);
      // Back to what ran before, also when only the first half of the load went in.
      if (back) try { this.hq.reloadContract({ live: true }); } catch { /* the first error is the one to tell */ }
      return this.refuse(owner, target, `load ${(e as Error).message}`,
        `הטעינה נכשלה: ${(e as Error).message}${back ? '' : `\nהתיקייה ${this.home} לא חזרה לאחור ועדיין על הגרסה החדשה. צריך לבדוק ידנית לפני restart של hq.`}`);
    }
    const from = this.loaded;
    this.setLoaded(target);
    this.bad = null;
    this.hq.store.setMeta(REFUSED_META, '');
    if (!changed) return;
    // Merged and here, and still not in effect: these wait for a deploy (and so does their task, by `live:`).
    const waiting = (await this.git('diff', '--name-only', installed, target, '--', ...DEPLOY_ONLY).catch(() => '')).split('\n').filter(Boolean);
    this.hq.store.emit('contract.loaded', owner, { from, to: target, waiting_deploy: waiting });
  }

  /** Why the checkout may not move, or null. The deploy refuses on the same. */
  private async checkoutProblem(target: string): Promise<{ key: string; why: string } | null> {
    const branch = await this.git('rev-parse', '--abbrev-ref', 'HEAD');
    if (branch !== 'main') return { key: 'branch', why: `התיקייה ${this.home} לא על main אלא על ${branch}.` };
    const dirty = await this.git('status', '--porcelain');
    if (dirty) return { key: 'dirty', why: `ב-${this.home} יש שינויים מקומיים, ולא דורסים אותם:\n${dirty.split('\n').slice(0, SHOWN).join('\n')}` };
    if (!(await this.git('merge-base', '--is-ancestor', 'HEAD', target).then(() => true, () => false))) {
      return { key: 'diverged', why: `ב-main של ${this.home} יש commits שלא ב-origin/main, ולכן אי אפשר לקדם אותו ב-fast-forward.` };
    }
    return null;
  }

  /** check:contract on a commit, in a copy of its own: nothing is checked out before it passes. */
  private async checkCommit(sha: string): Promise<string[]> {
    const dir = mkdtempSync(join(tmpdir(), 'contract-'));
    try {
      await this.run('bash', ['-c', 'set -o pipefail; git archive "$1" | tar -x -C "$2"', 'bash', sha, dir], this.home);
      return await this.check(dir);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  /** A git command that moves the checkout. false = a deploy holds the lock, and nothing ran. */
  private async locked(...args: string[]): Promise<boolean> {
    return (await this.run('bash', ['-c', LOCKED, 'bash', join(this.deployDir, 'lock'), ...args], this.home)).trim() === 'ok';
  }

  /** hq stays on what it has. Told once per fault: the commits that land on top of it carry the same one. */
  private refuse(owner: string, sha: string, fault: string, why: string): void {
    const key = createHash('sha1').update(fault).digest('hex').slice(0, 12);
    if (this.hq.store.getMeta(REFUSED_META) === key) return;
    this.hq.store.setMeta(REFUSED_META, key);
    this.hq.store.emit('contract.refused', owner, { sha, loaded: this.loaded, why: why.slice(0, 1000) });
    this.hq.mailbox.tell({ msg_id: `contract-refused-${key}-${sha.slice(0, 7)}`, from: 'hq', to: owner, kind: 'system', priority: 'now',
      body: `הגרסה החדשה של האמנות ו-\`org.yaml\` (${sha.slice(0, 7)}) לא נטענה, ו-hq ממשיך עם הקודמת (${this.loaded?.slice(0, 7) ?? 'לא ידוע'}). ${why}\n`
        + 'אחרי תיקון היא נטענת מעצמה תוך כמה דקות. על אותה תקלה לא תבוא עוד הודעה.' });
  }
}
