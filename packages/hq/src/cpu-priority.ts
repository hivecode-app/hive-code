// Who gets the CPU first when this machine is full. Between cgroups the CPU goes by weight, and on 26/12 (load 18–25 on 8 cpus)
// every container, build and worker's browser weighed as much as all the shifts together. hq (1000), the site, the shared
// browser and the shifts' slice (100 each) stay as their units say. Below them:
//   a lead's or the manager's shift: LEAD against 100 of each other shift, inside the shifts' slice: the owner talks to them;
//   containers (rootless podman runs them all in the user manager's user.slice): YIELD, all of them together;
//   a browser a worker opened that moved itself to a scope of its own, out of its shift: STRAY.
// A `company-run` build is lower from its start (heavy.ts scopeProps). A weight only matters while the CPU is full: nothing is
// capped or stopped. A weight that is neither the default nor the one set here belongs to someone else, and stays.
// The automation is `cpu-priority` in org.yaml; without it, or switched off, what was set here goes back to the default.
// Containers of a system docker are under root's cgroup, out of a user's reach.
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ENV } from '@company/shared';
import type { Hq } from './hq.ts';
import { shiftsSlice } from './memory-limit.ts';
import { LOCAL } from './nodes.ts';
import { getIdentity } from './org.ts';
import { shiftUnit } from './shifts.ts';

export const AUTOMATION = 'cpu-priority';
export const SWEEP_MS = 30_000;
const DEFAULT = 100;
export const LEAD = 500;
export const YIELD = 20;
export const STRAY = 10;

/**
 * systemd, not the cgroup file: the shifts' slice has no cpu controller until a unit in it asks for a weight. Back to the default
 * is 100 in so many words: after an empty `CPUWeight=` the kernel kept the old weight (measured, systemd 255).
 */
export type SetWeight = (unit: string, weight: number) => Promise<void>;
const setWeight: SetWeight = (unit, weight) => new Promise((resolve, reject) => {
  execFile('systemctl', ['--user', 'set-property', '--runtime', unit, `CPUWeight=${weight}`], { timeout: 15_000 },
    (err, _out, stderr) => (err ? reject(new Error(`${unit}: ${(stderr || err.message).trim().slice(0, 200)}`)) : resolve()));
});

export class CpuPriority {
  private hq: Hq;
  set: SetWeight = setWeight;
  /** The cgroup of the user manager's app.slice; null = this hq is not the installed one, and touches nothing. Replaced in tests. */
  app: string | null;
  proc = '/proc';
  constructor(hq: Hq) {
    this.hq = hq;
    const shifts = shiftsSlice();
    this.app = shifts && dirname(shifts);
  }

  private enabled(): boolean {
    const r = this.hq.store.db.prepare(`SELECT key FROM toggles WHERE key LIKE ? ORDER BY key LIMIT 1`).get(`%/${AUTOMATION}`) as { key: string } | undefined;
    return !!r && this.hq.store.toggle(r.key);
  }

  async sweep(): Promise<void> {
    if (!this.app) return;
    const on = this.enabled();
    const targets = [{ dir: join(dirname(this.app), 'user.slice'), unit: 'user.slice', weight: YIELD }, ...this.leads(this.app), ...await this.strayBrowsers(this.app)];
    const failed: string[] = [];
    let shiftSet = false;
    for (const { dir, unit, weight } of targets) {
      if (!existsSync(dir)) continue;
      const now = await readFile(join(dir, 'cpu.weight'), 'utf8').then(Number, () => DEFAULT);
      if (now !== (on ? DEFAULT : weight)) continue;
      try { await this.set(unit, on ? weight : DEFAULT); shiftSet ||= weight === LEAD; } catch (e) {
        if (existsSync(dir)) failed.push((e as Error).message);
      }
    }
    // systemd also rewrites the memory.high of the shifts beside it (measured), so what hq raised is raised again now, not in 10 seconds.
    if (shiftSet) await this.hq.memoryLimit.sweep();
    if (failed.length) throw new Error(failed.join('; '));
  }

  private leads(app: string): { dir: string; unit: string; weight: number }[] {
    return this.hq.shifts.active().flatMap((s) => {
      if (s.machine !== LOCAL || s.kind === 'foreign') return [];
      if (s.identity !== this.hq.cfg.managerId && !['lead', 'resident'].includes(getIdentity(this.hq.store, s.identity)?.lifecycle ?? '')) return [];
      const unit = s.unit ?? shiftUnit(s.id);
      return [{ dir: join(app, 'app-shifts.slice', unit), unit, weight: LEAD }];
    });
  }

  /** `app-org.chromium.Chromium-<pid>.scope`, when that process carries a shift's environment. The shared browser and the owner's own do not. */
  private async strayBrowsers(app: string): Promise<{ dir: string; unit: string; weight: number }[]> {
    const scopes = (await readdir(app)).flatMap((unit) => { const m = /^app-.*(?:chrom|brave|edge).*-(\d+)\.scope$/i.exec(unit); return m ? [{ unit, pid: m[1]! }] : []; });
    const mine = await Promise.all(scopes.map(({ pid }) => readFile(join(this.proc, pid, 'environ'), 'utf8')
      .then((env) => env.split('\0').some((v) => v.startsWith(`${ENV.shift}=`)), () => false)));
    return scopes.filter((_, i) => mine[i]).map(({ unit }) => ({ dir: join(app, unit), unit, weight: STRAY }));
  }
}
