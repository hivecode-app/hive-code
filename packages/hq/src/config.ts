// hq configuration. Everything lives under the state dir (B.11) — never /tmp.
// Override order: generic defaults < company/org.yaml (manager, monitoring_lead, residents)
// < $STATE/hq.config.json < env. Nothing of one particular company lives in the defaults: a company's
// own values (names, domains, accounts, Telegram) come from its hq.config.json (the main server's is
// company/hq.config.json, installed by scripts/deploy.sh hq).
import { existsSync, readFileSync } from 'node:fs';
import { cpus, homedir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { CACHE_TTL_MS } from './cache-use.ts';
import { parsedFile } from './file-cache.ts';
import { COMPANY_HOME_ENV, ENGINE_ROOT, companyDirOf, expandHome } from '@company/shared';
import type { TabConfig } from './tab/handoffs.ts';
import type { SiteSession } from './tab/sessions.ts';
import type { DictateConfig } from './dictate.ts';
import type { NodeDef } from './nodes.ts';
import { DEFAULT_HEAVY } from './heavy.ts';
import type { CodemagicConfig } from './codemagic-watch.ts';
import { APP_PACKAGE } from './pairing.ts';

export type Engine = 'claude' | 'codex';

export interface HqConfig {
  /** Temporary, owner-message-only Codex continuity. Off unless explicitly enabled. */
  codexLean?: boolean;
  /** Tests: the Claude Code version that shifts run (permission-mode.ts); absent = read from the install. */
  claudeVersion?: string | null;
  codexModel?: string;
  /** The codex CLI (codex-quota.ts reads the weekly quota through it). Default: the pinned one (scripts/install-codex.sh). */
  codexBin?: string;
  /** Codex task workers (codex-quota.ts): a new task goes to Codex only while the week is under this %. Default 20. */
  codexTaskMaxPercent?: number;
  /** codemagic-watch.ts: the token of the daily Codemagic minutes read. Absent = the automation reads nothing. */
  codemagic?: CodemagicConfig;
  /** Where a task's shifts had their TMPDIR (/tmp/t<N>), removed as the task closes (task 3209). Default /tmp; tests: their own, with no docker. */
  taskTmp?: { dir: string; dockerBin?: string };
  stateDir: string;
  dbPath: string;
  /** COMPANY_HOME: the company's checkout, company/ and memory/ at its root (shared company-home.ts). */
  companyHome: string;
  companyDir: string;            // the contract: <companyHome>/company (org.yaml, projects/*.md)
  host: string;
  port: number;
  managerId: string;             // receives escalations (org.yaml `manager`)
  monitoringLeadId: string;      // receives probe anomalies (org.yaml `monitoring_lead`)
  telegramChat: string;          // '' = no Telegram
  telegramCmd: string;
  defaultCwd: string;            // cwd for shifts without a task worktree
  /** systemd template for shifts (persistent; linked into ~/.config/systemd/user on first launch). */
  shiftTemplate: string;
  /** Extra listener serving only GET /health (for an external heartbeat), e.g. "0.0.0.0:7421". Off by default. */
  healthListen: string | null;
  morningFromHour: number;       // night mode ends on his first message from this hour (org.yaml `timezone`)
  timers: {
    retryGraceMs: number;        // #237: an empty zero-token error result waits this long for a new `init` of the same shift (the CLI's own retry)
    deliveryTimeoutMs: number;   // B.4: 60s without `delivered` → retry with resurrection → visible failure
    fyiExpireMs: number;         // a message for the record still waiting after this is closed `failed` with why (invariant 7): 24h
    watchdogMs: number;          // B.5: 15s
    schedulerMs: number;         // B.16: sweep every minute (also runs on slot-free)
    stuckAfterMs: number;        // B.5: 10 min without an event during a turn
    escalateBlockingAskMs: number; // A.4: 10 min
    pushAckTimeoutMs: number;    // B.8: an urgent item he hasn't taken in 5 min → Telegram, even with the app connected
    telegramAfterMs: number;     // #204: a GO / login he hasn't taken in 15 min → Telegram, even with the app connected
    appSeenMs: number;           // #204: no live link and no device seen in 10 min = the app is not connected
    fcmAckMs: number;            // task 1474: an FCM push the phone hasn't acked in 2 min = FCM does not reach him (Telegram may go)
    backupMs: number;            // B.11: hourly
    restAfterMs: number;         // B.2: 20 min idle → rest
    chatRestMs: number;          // a finished worker he wrote to stays up this long after its last answer
    restBgMaxMs: number;         // #175: background work keeps a shift up, but not past this long without an event
    restWakeMs: number;          // #175: a task whose worker rested is woken this long after ("check what you waited for")
    restWakes: number;           // a count, not a time: after this many such wakes, a task that rests again goes to its team lead
    restOnPressureMs: number;    // #128: a standing shift idle this long rests when a task waits for a slot
    livenessMs: number;          // bet 4: claude ping (get_context_usage) interval; unresponsive after 3 misses
    unresponsiveActMs: number;   // unresponsive this long → interrupt, half of it later a fresh process (resume)
    unresponsiveBusyMs: number;  // …this long instead, while a command of its runs, its memory is throttled or its machine is loaded
    taskRetryMs: number;         // a task whose shift just started is not restarted again within this window
    handoffGraceMs: number;      // this long to write a handoff before the stop: close_team on a standing worker's task, a task worker's done with none
    turnEndWaitMs: number;       // status done mid-turn: the turn ends first (its text may be his reply, #118), at most this long
    accountsMs: number;          // B.7: quota read per account (get_usage), 10 min
  };
  /** rotation.ts: what keeps a long conversation from being read, or written to the cache, whole again. */
  rotation: {
    enabled: boolean;
    restContextTokens: number;   // a worker that is still idle when its cache is about to expire compacts, when its context is over this
    cacheMs: Partial<Record<Engine, number>>; // how long each agent's prompt cache lives; the compaction comes at 90% of it. An agent not here does not compact at rest
    restCompactMs: number;       // ... and is given up after this long
    maxContextTokens: number;    // safety net: a working shift over this rotates at the end of its turn (0 = never)
    handoffWaitMs: number;       // the handoff hq asked for comes within this, or the shift goes on (rests / keeps working) as before
    compactContextTokens: number; // a shift (standing, or a task's) over this compacts in its next quiet moment, while its cache is warm (0 = never)
    compactQuietMs: number;      // ... quiet = no turn, no tool, no background work, no mail, nothing waiting on him, this long
  };
  /** The model and effort every Claude shift starts with (--model, --effort); a Codex shift takes the effort too. The model is always passed: on --resume the
   *  CLI otherwise brings back the model the session last used, and a session a safety classifier once moved to a fallback
   *  model stays on it for good (eli 22/10 → 27/10 on claude-opus-4-8, alone in the company). effort null = the CLI's own. */
  engine: {
    model: string | null;
    effort: string | null;
    /** identity id → model, over `model`: that worker alone, not its team and not its task workers. */
    modelByIdentity: Record<string, string>;
    /** org.yaml team id → effort, over `effort`. It covers the team's task workers too (org.ts teamOf): by their
     *  project's team, and an errand without a project by its opener's, so personal's helpers run at its effort. */
    effortByTeam: Record<string, string>;
    /** Projects whose Claude shifts have PreToolUse answered inside shift-host, with no process per tool call
     *  (docs/decisions/0002, step 1). The rest keep the command hook. */
    hostGuard: string[];
    /** Projects whose Claude shifts have the `company` tools answered inside shift-host, with no server process per worker
     *  (docs/decisions/0002, step 2). The rest keep the stdio server. */
    hostMcp: string[];
  };
  /** mailbox.ts heldUntil: a worker's message that can wait is gathered with the others, one wake for all of them. */
  batching: {
    enabled: boolean;
    gatherMs: number;            // the oldest gathered message waits at most this long
  };
  capacity: {
    // Each of these is a setting (deploy/README.md, "How many workers run"). Those that follow the size of the machine default to
    // a share of it (capacityFor).
    reserveMb: number;           // B.5: free memory no shift or heavy run is let into
    runsMb: number;              // kept for heavy runs (company-run), also while none runs; workers never enter it
    burstMb: number;             // free memory kept for the growth of all the running workers together, when they did not need more lately
    // Measured 31/12/2026 and 01/01/2027 on the owner's server: anon + shmem of each task shift's cgroup every 30 seconds, 475
    // readings. A quiet one holds 210MB (p90 270); the mean of all is 235 to 475, by how many tests they run outside the queue.
    // One grew by at most 2.0GB in 10 minutes, all together by 6.1GB: burstMb and the reserve on a 24GB machine.
    workerMb: number;            // what one more worker takes
    cpuWork: number;             // cores a shift that just started is taken to add, until the load shows it (measured: mean 0.7)
    residents: string[];         // resident pool (not counted in work slots): org.yaml `resident: true`, else the manager
    /** Not how many run: memory and load decide that. Only a stop for a fault that opens workers without end. */
    maxSlots: number;
    runsWaitMaxMin: number;      // a new heavy run would wait longer than this: no new tasks that are not urgent (scheduler.ts runsHold)
    maxLoad: number;             // #224: no new shift here while load1 per CPU is over this (load from outside the shifts too)
    // Task 1547: MemAvailable alone let 15 shifts and three unreserved builds in until hq froze (08/11 07:12: 0.4GB free,
    // swap 4070 of 4095MB). See memPressure() in scheduler.ts for the reasons behind the numbers.
    psiMaxPct: number;           // memory PSI `some avg10` at or over this: the machine is stalling on memory, nothing new starts
    swapLowMb: number;           // free swap under this (on a machine with swap): the reserve grows by swapLowExtraMb
    swapLowExtraMb: number;
    swapPsiPct: number;          // …only while memory PSI `some avg10` is at least this too (swap full of cold pages alone is not pressure)
  };
  /** What the disk cleaning may remove, at 80% and once a day: only the company's own files, or, when the owner says so with
   *  'machine', what others left on the machine too (docker images and volumes, /tmp, the npm, Go and Dart caches). */
  diskClean: 'machine' | 'company';
  /** B.11: hq.db backups kept (backup.ts): the newest `hourly`, and the newest of each of the last `daily` days. */
  backups: { hourly: number; daily: number };
  /** resources-design.md §1, `reserve`: the classes of heavy work (heavy.ts parseHeavy: class, mem, cpu, disk, timeout, max_minutes, exclusive, env), and
   *  the memory the leases of one machine may hold together: `machines.<name>.memMb` (`local` = this one), else `budgetPct` of its total. */
  heavy: { classes: unknown[]; budgetPct: number; machines: Record<string, { memMb?: number }>;
    /** Task 1547: a lease here also needs this share of its ceiling free now, over the reserve (leases.ts blockedBy). */
    liveSharePct: number;
    /** Task 2278: a lease also needs this share of its class's cpus idle on its machine now (leases.ts cpuShort) … */
    cpuSharePct?: number;
    /** … but not for longer than this: after it the lease is granted anyway, held to its CPUQuota. A p0 never waits for CPU. */
    cpuMaxWaitMin?: number };
  /** cost-watch.ts: a task's lead hears when it cost this many times the usual task (over 1; 3 by default). */
  costWatch?: { times?: number };
  /** WebAuthn and device pairing (auth.ts). */
  auth: {
    rpId: string;                // passkeys are bound to this host (and its subdomains)
    rpName: string;
    /** Accepted clientData origins: the web app, plus `android:apk-key-hash:<b64url sha256>` for the APK. */
    origins: string[];
    /** The web app. Its origin hosts the pairing link (`<origin>/pair?code=…`, pairing.ts); null = code only. */
    appUrl: string | null;
    pairCodeMs: number;
    /** The passkey's user, as the phone's password manager shows it. */
    userName: string;
    userDisplayName: string;
  };
  /** hq's public URL (api.hq behind Caddy): deploy and verify-prod check it from the outside. null = local only. */
  apiUrl: string | null;
  /** The origin of the `show` documents (artifact-origin.ts), never the app's own. null = derived from auth.appUrl. */
  artifactOrigin: string | null;
  /** VAPID subject for web push (a mailto: or https: URL), used only when vapid.json is first created. */
  pushContact: string;
  /** Optional import of the owner's own Claude memory dirs into L3 (the bet-9 corpus). Read-only. */
  memoryImport: { domain: string; dir: string }[];
  /** dictate-server for the app's mic (dictate.ts). token: DICTATE_TOKEN from hq.env; null = the mic shows an error.
   *  live.account: text while he speaks, through Claude's dictation (dictate-live.ts); null = off. */
  dictate: DictateConfig;
  /** B.7: the accounts the company runs on. managed=false is the CLI's own ~/.claude login, never touched
   *  (dir-0016); managed=true gets its own config dir under state/accounts/<name>. */
  accounts: AccountDef[];
  /** The owner's global Claude dir: read-only for us, source of the shared projects/sessions symlinks. */
  claudeHome: string;
  /** B.9 tab handoff: the phone page listener (tab.hq behind Caddy) and the shared Chrome's CDP. */
  tab: TabConfig;
  /** The sites the shared Chrome is kept signed in to (tab/sessions.ts), each with the cookie that is there only while signed
   *  in and a page behind the login. The company's own list: none here. */
  browserSessions?: { sites?: SiteSession[] };
  /** The live app release dir (scripts/deploy.sh app): its app-release.json and APK feed the in-app update. null = none. */
  appReleaseDir: string | null;
  /** Other machines that take task shifts over ssh (nodes.ts). None = everything runs here. */
  nodes: NodeDef[];
  /** A second vantage point for probes (probes.ts): ssh target that runs curl; `name` is how resources.ts shows it. null = no second check. */
  probeWitness: { ssh: string; identityFile: string | null; name?: string } | null;
  /** Probe kinds of the company's own (probe-kit.ts): the modules in it that export `kinds`. Default: the copy the last deploy installed (company-installed.ts), else <companyDir>/local/hq-probes. */
  probeKindsDir?: string;
  /** night.ts: how the owner says a project's name ("לילה, רק <name>"), spoken name → project id. Ids and their case need none. */
  projectAliases: Record<string, string>;
  /** The APK's applicationId, for assetlinks.json and the pairing page's intent (pairing.ts). Default APP_PACKAGE. */
  appPackage: string;
  /** resources.ts: `map` sends an exact cgroup, container or compose-project name to a project id (`<machine>:<name>` on one machine only; `cmd:<text>` a scope by its command lines); what it and the defaults miss is shown as לא מזוהה. */
  resources: { map: Record<string, string> };
}

export interface AccountDef {
  name: string;
  label: string;
  /** Email he asked to connect, or just its local part (verified after every login). Empty = any account. */
  expect: string;
  managed: boolean;
}

export interface OrgDefaults { manager?: string; monitoringLead?: string; residents: string[] }

/** What hq takes from company/org.yaml as defaults. A missing or broken file gives none. */
export function orgDefaults(companyDir: string): OrgDefaults {
  try {
    const org = parsedFile(join(companyDir, 'org.yaml'), parse) as Record<string, unknown> | null;
    if (!org || typeof org !== 'object') return { residents: [] };
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const people = Array.isArray(org.identities) ? org.identities as { id?: unknown; resident?: unknown }[] : [];
    return {
      manager: str(org.manager), monitoringLead: str(org.monitoring_lead),
      residents: people.filter((p) => p?.resident === true && typeof p.id === 'string').map((p) => p.id as string),
    };
  } catch { return { residents: [] }; }
}

/** The same defaults from org.yaml as it is now, into a running hq's config (company-sync.ts). A field that did not follow
 *  org.yaml (`was`) was set in hq.config.json, and stays. Returns what it read, the `was` of the next time. */
export function followOrg(cfg: HqConfig, was: OrgDefaults): OrgDefaults {
  const now = orgDefaults(cfg.companyDir);
  const residents = (o: OrgDefaults, manager: string) => (o.residents.length ? o.residents : [manager]);
  const { managerId } = cfg;
  if (cfg.monitoringLeadId === (was.monitoringLead ?? managerId)) cfg.monitoringLeadId = now.monitoringLead ?? now.manager ?? managerId;
  if (now.manager && was.manager === managerId) cfg.managerId = now.manager;
  if (cfg.capacity.residents.join() === residents(was, managerId).join()) cfg.capacity.residents = residents(now, cfg.managerId);
  return now;
}

/** Where the company is, from one source (COMPANY_HOME, shared company-home.ts), first match wins: overrides
 *  (companyHome, then the legacy companyDir), env COMPANY_HOME, the file's companyHome, the file's companyDir, env
 *  AGENT_COMPANY_DIR, else the engine repo itself (no company in it since the split: the generic defaults). A legacy companyDir means
 *  home = its parent, as hq read memory/ before COMPANY_HOME. */
export function companyLocation(overrides: Partial<HqConfig>, fromFile: Partial<HqConfig>,
  env: NodeJS.ProcessEnv = process.env, engineRoot = ENGINE_ROOT): { companyHome: string; companyDir: string } {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const steps: [kind: 'home' | 'dir', v: string | undefined][] = [
    ['home', str(overrides.companyHome)], ['dir', str(overrides.companyDir)], ['home', str(env[COMPANY_HOME_ENV])],
    ['home', str(fromFile.companyHome)], ['dir', str(fromFile.companyDir)], ['dir', str(env.AGENT_COMPANY_DIR)],
  ];
  const hit = steps.find(([, v]) => v);
  if (!hit) return { companyHome: engineRoot, companyDir: companyDirOf(engineRoot) };
  const p = resolve(expandHome(hit[1]!));
  return hit[0] === 'home' ? { companyHome: p, companyDir: companyDirOf(p) } : { companyHome: resolve(p, '..'), companyDir: p };
}

export function defaultStateDir(): string {
  return process.env.AGENT_COMPANY_STATE ?? join(homedir(), '.local', 'state', 'agent-company');
}

/** The capacity settings that follow the size of a machine: here when they are not set, and on a node for what its own entry does not set. */
export function capacityFor(totalMb: number, cpus: number): Pick<HqConfig['capacity'], 'reserveMb' | 'runsMb' | 'burstMb' | 'maxSlots'> {
  return { reserveMb: Math.round(totalMb / 6), runsMb: Math.round(totalMb / 3), burstMb: Math.round(totalMb / 12), maxSlots: 8 * cpus };
}

export function loadConfig(overrides: Partial<HqConfig> = {}): HqConfig {
  const stateDir = overrides.stateDir ?? defaultStateDir();
  const file = join(stateDir, 'hq.config.json');
  let fromFile: Partial<HqConfig> = {};
  if (existsSync(file)) fromFile = JSON.parse(readFileSync(file, 'utf8')) as Partial<HqConfig>;
  const { companyHome, companyDir } = companyLocation(overrides, fromFile);
  const org = orgDefaults(companyDir);
  const managerId = overrides.managerId ?? fromFile.managerId ?? org.manager ?? 'manager';
  const base: HqConfig = {
    stateDir,
    dbPath: join(stateDir, 'hq.db'),
    companyHome,
    companyDir,
    host: '127.0.0.1',
    port: 7420,
    managerId,
    monitoringLeadId: org.monitoringLead ?? managerId,
    telegramChat: '',
    telegramCmd: join(homedir(), 'bin', 'telegram-send'),
    defaultCwd: homedir(),
    shiftTemplate: resolve(import.meta.dirname, '..', '..', 'shift-host', 'systemd', 'company-shift@.service'),
    healthListen: null,
    morningFromHour: 5,
    timers: {
      retryGraceMs: 8_000,
      deliveryTimeoutMs: 60_000,
      fyiExpireMs: 24 * 60 * 60_000,
      watchdogMs: 15_000,
      schedulerMs: 60_000,
      stuckAfterMs: 10 * 60_000,
      escalateBlockingAskMs: 10 * 60_000,
      pushAckTimeoutMs: 5 * 60_000,
      telegramAfterMs: 15 * 60_000,
      appSeenMs: 10 * 60_000,
      fcmAckMs: 2 * 60_000,
      backupMs: 60 * 60_000,
      restAfterMs: 20 * 60_000,
      chatRestMs: 5 * 60_000,
      restBgMaxMs: 3 * 60 * 60_000,
      restWakeMs: 10 * 60_000,
      restWakes: 2,
      restOnPressureMs: 5 * 60_000,
      livenessMs: 5_000,
      unresponsiveActMs: 2 * 60_000,
      unresponsiveBusyMs: 10 * 60_000,
      taskRetryMs: 60_000,
      handoffGraceMs: 5 * 60_000,
      turnEndWaitMs: 3 * 60_000,
      accountsMs: 10 * 60_000,
    },
    rotation: { enabled: true, restContextTokens: 150_000, cacheMs: { claude: CACHE_TTL_MS }, restCompactMs: 4 * 60_000, maxContextTokens: 600_000, handoffWaitMs: 10 * 60_000,
      compactContextTokens: 250_000, compactQuietMs: 2 * 60_000 },
    engine: { model: 'claude-opus-5-5', effort: null, modelByIdentity: {}, effortByTeam: { personal: 'medium' }, hostGuard: [], hostMcp: [] },
    batching: { enabled: true, gatherMs: 10 * 60_000 },
    capacity: { ...capacityFor(totalmem() / 1048576, cpus().length), workerMb: 450, cpuWork: 1, runsWaitMaxMin: 20, residents: org.residents.length ? org.residents : [managerId], maxLoad: 1.5,
      psiMaxPct: 10, swapLowMb: 512, swapLowExtraMb: 2048, swapPsiPct: 1 },
    // Task 1531: 24 hourly + 7 daily of a 2.6GB hq.db (360MB each in zstd) were 29 files, 9.8GB of the server's disk. Five hours
    // back is enough to undo a bad hour; past that, one a day for a week.
    diskClean: 'company',
    backups: { hourly: 5, daily: 7 },
    heavy: { classes: DEFAULT_HEAVY, budgetPct: 65, machines: {}, liveSharePct: 50, cpuSharePct: 50, cpuMaxWaitMin: 20 },
    auth: {
      rpId: 'localhost',
      rpName: 'החברה',
      origins: [],               // the web app's origin and the APK's (install.sh, from the release)
      appUrl: null,
      pairCodeMs: 10 * 60_000,
      userName: 'owner',
      userDisplayName: 'owner',
    },
    dictate: { url: null, token: process.env.DICTATE_TOKEN || null, live: { account: null } },
    // The CLI's own ~/.claude login only. More accounts come from hq.config.json.
    accounts: [{ name: 'claude', label: 'Claude', expect: '', managed: false }],
    claudeHome: join(homedir(), '.claude'),
    tab: { listen: '127.0.0.1:7422', baseUrl: 'http://127.0.0.1:7422', cdpUrl: 'http://127.0.0.1:9222', ttlMin: 10, passkeys: true },
    appReleaseDir: '/var/www/hq-app/current',
    apiUrl: null,
    artifactOrigin: null,
    pushContact: 'mailto:owner@localhost',
    memoryImport: [],
    nodes: [],
    probeWitness: null,
    projectAliases: {},
    appPackage: APP_PACKAGE,
    resources: { map: {} },
  };
  const cfg: HqConfig = {
    ...base, ...fromFile, ...overrides,
    timers: { ...base.timers, ...fromFile.timers, ...overrides.timers },
    capacity: { ...base.capacity, ...fromFile.capacity, ...overrides.capacity },
    rotation: { ...base.rotation, ...fromFile.rotation, ...overrides.rotation,
      cacheMs: { ...base.rotation.cacheMs, ...fromFile.rotation?.cacheMs, ...overrides.rotation?.cacheMs } },
    batching: { ...base.batching, ...fromFile.batching, ...overrides.batching },
    engine: { ...base.engine, ...fromFile.engine, ...overrides.engine },
    backups: { ...base.backups, ...fromFile.backups, ...overrides.backups },
    auth: { ...base.auth, ...fromFile.auth, ...overrides.auth },
    tab: { ...base.tab, ...fromFile.tab, ...overrides.tab },
    dictate: { ...base.dictate, ...fromFile.dictate, ...overrides.dictate },
    resources: { map: { ...base.resources.map, ...fromFile.resources?.map, ...overrides.resources?.map } },
    heavy: { ...base.heavy, ...fromFile.heavy, ...overrides.heavy },
  };
  cfg.nodes = (cfg.nodes ?? []).map((n) => ({ ...n, projects: n.projects ?? [], maxLoad: n.maxLoad ?? 0.85,
    identityFile: n.identityFile ? expandHome(n.identityFile) : null }));
  if (cfg.probeWitness) cfg.probeWitness = { ssh: cfg.probeWitness.ssh, identityFile: cfg.probeWitness.identityFile ? expandHome(cfg.probeWitness.identityFile) : null,
    ...(cfg.probeWitness.name ? { name: cfg.probeWitness.name } : {}) };
  cfg.companyHome = companyHome;
  cfg.companyDir = companyDir;
  if (!overrides.dbPath && !fromFile.dbPath) cfg.dbPath = join(cfg.stateDir, 'hq.db');
  if (cfg.costWatch?.times !== undefined && !(Number(cfg.costWatch.times) > 1)) {
    console.warn(`[hq] costWatch.times ${JSON.stringify(cfg.costWatch.times)} is not a number over 1; using the default`);
    delete cfg.costWatch.times;
  }
  for (const k of ['unresponsiveActMs', 'unresponsiveBusyMs'] as const) {
    if (Number.isFinite(cfg.timers[k]) && cfg.timers[k] > 0) continue;
    console.warn(`[hq] timers.${k} ${JSON.stringify(cfg.timers[k])} is not a number over 0; using the default`);
    cfg.timers[k] = base.timers[k];
  }
  if (!Number.isInteger(cfg.timers.restWakes) || cfg.timers.restWakes < 0) {
    console.warn(`[hq] timers.restWakes ${JSON.stringify(cfg.timers.restWakes)} is not a whole number from 0 up; using the default`);
    cfg.timers.restWakes = base.timers.restWakes;
  }
  if (process.env.HQ_PORT) cfg.port = Number(process.env.HQ_PORT);
  if (process.env.HQ_HOST) cfg.host = process.env.HQ_HOST;
  return cfg;
}
