import { ProjectIcons, type IconAsk } from './project-icons.ts';
import { applyWorkSettings, setupCommand, type SetupCommand } from './onboarding.ts';
// `company hq` composition root: one process (B.1) wiring store, mailboxes, inbox, scheduler,
// watchdog, probe-runner, push, backups and the API. Timers are plain intervals; every loop is
// independently guarded so one failing loop never stops the others.
import { g, loadNames, OWNER, pastText, pre, readServersData } from '@company/shared';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { followOrg, orgDefaults, type HqConfig, type OrgDefaults } from './config.ts';
import { Store } from './store.ts';
import { readCharter, repoOfWorktree, runGit } from './workspace.ts';
import { onSpawnerDown } from './spawner.ts';
import { syncOrg, getIdentity, listIdentities, listProjects, listTones, projectLead, renameTaskWorkers, type IdentityRow } from './org.ts';
import { Inbox } from './inbox.ts';
import { Artifacts } from './artifacts.ts';
import { ownerCompletions } from './owner-completions.ts';
import { Conversations } from './conversations.ts';
import { AwaitingBoard, DEPLOY_STUCK_MS } from './awaiting.ts';
import { LIVE_EVERY_MS, LiveWatch, type LiveGit, type LiveRun } from './live.ts';
import { recordedTaskPrs } from './task-prs.ts';
import { Estimates } from './estimates.ts';
import { Wakes } from './wakes.ts';
import { QuotaStops } from './quota-stops.ts';
import { OwnerWhenFullWatch } from './owner-when-full.ts';
import { Access, type JobRunner } from './access.ts';
import { Leases } from './leases.ts';
import { ShiftManager, TemplateLauncher, type Launcher, type ConnectionFactory } from './shifts.ts';
import { Mailbox, noForeignInjector, type ForeignInjector } from './mailbox.ts';
import { Uploads } from './uploads.ts';
import { RemoteFiles } from './remote-files.ts';
import { AppReleases } from './app-release.ts';
import { Scheduler } from './scheduler.ts';
import { taskContext } from './task-context.ts';
import { Decisions } from './decisions.ts';
import { ghApi, markUnverified, missingProof, proofAtCall, type ProofDeps } from './task-proof.ts';
import { Night, type IssueSource } from './night.ts';
import { Watchdog } from './watchdog.ts';
import { workerLoad } from './worker-load.ts';
import { Rotator } from './rotation.ts';
import { ProbeRunner, registerProbeKinds } from './probes.ts';
import { setProbeSshDir } from './probe-ssh.ts';
import { loadProbeKinds } from './probe-kit.ts';
import { backupKind } from './backup-probe.ts';
import { tlsExpiryKind } from './tls-expiry.ts';
import { tlsValidKind } from './tls-valid.ts';
import { Pusher, loadOrCreateVapid, telegramVia, type TelegramSend, type WebPushSend } from './push.ts';
import { fcmFromFile, type FcmSend } from './fcm.ts';
import { backupOnce } from './backup.ts';
import { board } from './board.ts';
import { openedBy, openTasks } from './open-tasks.ts';
import { Home } from './home.ts';
import { probeKindsDir } from './company-installed.ts';
import { MemoryFiles, type Run } from './memory-files.ts';
import { CompanySync, EVERY_MS as COMPANY_SYNC_EVERY_MS, type ContractCheck } from './company-sync.ts';
import { PressureWatch } from './pressure-watch.ts';
import { CostWatch } from './cost-watch.ts';
import { CI_WATCH_EVERY_MS, CiWatch } from './ci-watch.ts';
import { TaskCatalog } from './task-product.ts';
import { UnreservedWatch } from './unreserved-watch.ts';
import { LoadWatch } from './load-watch.ts';
import { MemoryLimit, SWEEP_MS as MEMORY_LIMIT_EVERY_MS } from './memory-limit.ts';
import { CpuPriority, SWEEP_MS as CPU_PRIORITY_EVERY_MS } from './cpu-priority.ts';
import { UnidentifiedWatch } from './unidentified-watch.ts';
import { CodemagicWatch } from './codemagic-watch.ts';
import { DiskWatch } from './disk-watch.ts';
import { LeftoversGc } from './leftovers-gc.ts';
import { Resources, SAMPLE_EVERY_MS } from './resources.ts';
import { SpinWatch } from './spin-watch.ts';
import { StallWatch, type OpenFilesReader } from './stall-watch.ts';
import { ErrorWatch } from './error-watch.ts';
import { ModelSwitch } from './model-switch.ts';
import { FreshConversation } from './fresh-conversation.ts';
import { startApi, loadOrCreateToken, health, ACCOUNTS_KEY_FILE, type ApiServer } from './api.ts';
import { Auth } from './auth.ts';
import { Ingest, startIngestSocket, type Ticketer } from './ingest.ts';
import { AccountManager, type AccountDeps } from './accounts.ts';
import { TabHandoffs } from './tab/handoffs.ts';
import { CdpTabBrowser, type TabBrowser } from './tab/browser.ts';
import { startTabServer, type TabServer } from './tab/server.ts';
import { PasskeyVault } from './tab/passkeys.ts';
import { BrowserTabs, AUTOMATION as BROWSER_TABS, type TabsCdp } from './tab/tabs.ts';
import { BrowserSessions, AUTOMATION as BROWSER_SESSIONS, type SessionsCdp } from './tab/sessions.ts';
import { Cdp } from './tab/cdp.ts';
import { clockOf, hhmm, readTimeZone } from './timezone.ts';
import { dateOf } from './company-day.ts';
import { LoopWatch, timeStatements } from './loop-watch.ts';
import { UsageFeed } from './usage.ts';
import { Searcher } from './search.ts';
import { Checkpointer } from './checkpoint.ts';
import { AUTOMATION as FREEZE_AUTOMATION, FREEZE_COUNT, FREEZE_REF, FreezeWatch, freezeItem } from './freeze-watch.ts';
import { markStuck, workerTask } from './permission-mode.ts';
import { CodexQuota, type CodexLimitsReader } from './codex-quota.ts';
import { LOCAL, NODE_AWAY_MS, Nodes, RoutingLauncher, nodeToggle, q, type RemoteNode, type SshRun } from './nodes.ts';

/** A broken key file turns FCM off (Web Push and Telegram still work) rather than keeping hq down. */
function fcmOrOff(file: string): FcmSend | null {
  try { return fcmFromFile(file); } catch (e) { console.error(`fcm off: ${(e as Error).message}`); return null; }
}
/** The phone view's own diagnostics go to the journal, not the event log (frames and taps are not events). */
const tabLog = (msg: string, data?: unknown) => console.log(`tab: ${msg}${data === undefined ? '' : ` ${JSON.stringify(data)}`}`);

export interface HqDeps {
  launcher?: Launcher;
  connect?: ConnectionFactory;
  foreign?: ForeignInjector;
  telegram?: TelegramSend;
  webPush?: WebPushSend;
  /** FCM HTTP v1 (fcm.ts); default: the key in stateDir/fcm-service-account.json, none = FCM off. null = off. */
  fcm?: FcmSend | null;
  ticketer?: Ticketer;
  issues?: IssueSource;
  accounts?: AccountDeps;
  tabBrowser?: TabBrowser;
  /** The connection the tab keeper watches Chrome on (tab/tabs.ts); tests inject a fake. */
  tabsCdp?: TabsCdp;
  sessionsCdp?: SessionsCdp;
  /** git/gh runner for the rolling memory PR (memory-files.ts). */
  memoryRun?: Run;
  /** The contract check after the company's checkout moved (company-sync.ts); tests inject one. */
  contractCheck?: ContractCheck;
  /** The open-*.md of a project, for stall-watch.ts (default: the company repo). */
  openFiles?: OpenFilesReader;
  /** ssh for the nodes (nodes.ts). */
  ssh?: SshRun;
  /** The Claude Code a shift that starts now gets (model-switch.ts); default: not known, and no shift counts as old. */
  claudeVersion?: () => string | null;
  /** Starts the jobs of request_access (access.ts). */
  accessRunner?: JobRunner;
  /** Reads Codex's rate limits (codex-quota.ts; default: a short-lived `codex app-server`). */
  codexLimits?: CodexLimitsReader;
  setupCommand?: SetupCommand;
  /** Asks Claude for a project's icon (project-icons.ts); tests inject one. */
  iconAsk?: IconAsk;
  /** What production runs (live.ts): GitHub, and the charters' `live:` commands. */
  liveGit?: LiveGit;
  liveRun?: LiveRun;
  /** `gh api <args>`, for the PR check before a task closes (task-proof.ts). */
  ghApi?: (args: string[]) => Promise<string>;
  now?: () => number;
}

/** The adapter (engine lane) exposes injectForeign; use it when present, otherwise a visible-failure stub. */
async function loadForeignInjector(): Promise<ForeignInjector> {
  try {
    const mod = (await import('@company/adapter' as string)) as { injectForeign?: ForeignInjector['injectForeign'] };
    if (typeof mod.injectForeign === 'function') return { injectForeign: mod.injectForeign };
  } catch { /* not built yet */ }
  return noForeignInjector;
}

/** Constructed on first use so `--state <dir>` for tooling (token, backup) doesn't trip the template check. */
function lazyTemplateLauncher(cfg: HqConfig): Launcher {
  let l: TemplateLauncher | null = null;
  const get = () => (l ??= new TemplateLauncher(cfg.stateDir, cfg.shiftTemplate));
  return { launch: (s) => get().launch(s), kill: (id, u) => get().kill(id, u) };
}

/** A worker short of memory answers up to 20 seconds late, and not every time: the board says "לא עונה" only after this. */
const UNANSWERED_SHOWN_MS = 60_000;

export class Hq {
  readonly setupCommand: SetupCommand;
  readonly icons: ProjectIcons;
  readonly store: Store;
  readonly auth: Auth;
  readonly inbox: Inbox;
  readonly conversations: Conversations;
  readonly awaiting: AwaitingBoard;
  readonly live: LiveWatch;
  readonly estimates: Estimates;
  readonly wakes: Wakes;
  readonly quotaStops: QuotaStops;
  readonly ownerWhenFull: OwnerWhenFullWatch;
  readonly access: Access;
  readonly leases: Leases;
  readonly shifts: ShiftManager;
  readonly mailbox: Mailbox;
  readonly artifacts: Artifacts;
  readonly uploads: Uploads;
  /** What a worker on a node attaches is pulled from there (tell files, show). */
  readonly remoteFiles: RemoteFiles;
  readonly appReleases: AppReleases;
  readonly scheduler: Scheduler;
  readonly night: Night;
  readonly watchdog: Watchdog;
  readonly rotator: Rotator;
  readonly probes: ProbeRunner;
  readonly pusher: Pusher;
  readonly ingest: Ingest;
  readonly accounts: AccountManager;
  /** Codex's weekly quota, for task workers on Codex (codex-quota.ts). */
  readonly codexQuota: CodexQuota;
  readonly tab: TabHandoffs;
  /** Who owns each tab of the shared Chrome, and closing what nobody needs (task 2223). */
  readonly browserTabs: BrowserTabs;
  readonly browserSessions: BrowserSessions;
  passkeys?: PasskeyVault;
  readonly home: Home;
  readonly decisions: Decisions;
  /** The usage card's events, kept in memory (usage.ts, task 1505): GET /api/home never reads the log. */
  readonly usageFeed: UsageFeed;
  /** The search's own thread (search.ts). */
  readonly searcher: Searcher;
  /** The WAL's checkpoints, off this event loop (checkpoint.ts). */
  readonly checkpointer: Checkpointer;
  readonly memoryFiles: MemoryFiles;
  /** The company's checkout follows its origin/main (company-sync.ts). */
  readonly companySync: CompanySync;
  readonly stallWatch: StallWatch;
  readonly spinWatch: SpinWatch;
  readonly errorWatch: ErrorWatch;
  readonly modelSwitch: ModelSwitch;
  readonly freshConversation: FreshConversation;
  readonly pressureWatch: PressureWatch;
  readonly memoryLimit: MemoryLimit;
  readonly cpuPriority: CpuPriority;
  readonly unreservedWatch: UnreservedWatch;
  readonly loadWatch: LoadWatch;
  readonly costWatch: CostWatch;
  readonly catalog: TaskCatalog;
  readonly ciWatch: CiWatch;
  readonly unidentifiedWatch: UnidentifiedWatch;
  readonly codemagicWatch: CodemagicWatch;
  readonly diskWatch: DiskWatch;
  readonly leftovers: LeftoversGc;
  readonly resources: Resources;
  readonly nodes: Nodes;
  /** hq's own event loop, frozen (loop-watch.ts): `hq.event_loop_stall`, and every 10 minutes `hq.event_loop`. */
  readonly loopWatch = new LoopWatch((r) => this.store.emit('hq.event_loop_stall', null, r), { onBegin: (w) => this.freezeWatch.mark(w),
    summary: (s) => this.store.emit('hq.event_loop', null, s) });
  /** hq frozen for 45 seconds: a worker thread kills it for systemd to restart, and the next one tells him (freeze-watch.ts). */
  readonly freezeWatch: FreezeWatch;
  private tabServer: TabServer | null = null;
  private ingestServer: Server | null = null;
  private timers: NodeJS.Timeout[] = [];
  private api: ApiServer | null = null;
  private healthServer: Server | null = null;

  /**
   * «מה קרה כאן בעבר» for an approval request that names a server, component and action of the company's fault list
   *, or null. Information on the card and to the worker who asks: whatever goes wrong here, the request goes on.
   */
  past(texts: string[], identity: string, ref: string): string | null {
    try {
      const r = pastText(texts.join('\n'), readServersData(this.cfg.companyHome));
      if (r) this.store.emit('go.past', identity, { ref, faults: r.faults });
      return r?.text ?? null;
    } catch (e) {
      try { this.store.emit('go.past_failed', identity, { ref, error: (e as Error).message }); } catch { /* the request goes on */ }
      return null;
    }
  }

  readonly cfg: HqConfig;
  constructor(cfg: HqConfig, deps: HqDeps = {}) {
    this.setupCommand = deps.setupCommand ?? setupCommand;
    this.icons = new ProjectIcons(this, deps.iconAsk);
    this.cfg = cfg;
    this.orgWas = orgDefaults(cfg.companyDir);
    this.store = new Store(cfg.dbPath, { now: deps.now, managerName: loadNames(cfg.companyDir, cfg.managerId).manager.name });
    this.store.ensureToggle('codex/lean', cfg.codexLean ?? false, 'Codex זמני: רק פניות שלך, עובד פעיל אחד בכל רגע');
    cfg.codexLean = this.store.toggle('codex/lean');
    this.inbox = new Inbox(this.store);
    this.auth = new Auth(this.store, cfg.auth);
    this.nodes = new Nodes(cfg.nodes, cfg.stateDir, deps.ssh);
    // A node's switch, on by default: off, nothing new starts there (what runs there finishes there).
    for (const n of cfg.nodes) this.store.ensureToggle(nodeToggle(n.name), true, `משימות רצות גם על ${n.name}`);
    // A launcher given by the caller (tests) launches on every machine itself. Routed with no nodes too: a run on a node
    // since removed (the last one included) is NodeGone, never stopped here as if it were local (#562).
    const launcher = deps.launcher ?? new RoutingLauncher(lazyTemplateLauncher(cfg), this.nodes, cfg.stateDir);
    this.shifts = new ShiftManager(this.store, cfg, launcher, deps.connect);
    this.shifts.nodes = this.nodes;
    this.uploads = new Uploads(this.store, cfg.stateDir, cfg.dictate);
    this.remoteFiles = new RemoteFiles(this.store, cfg.stateDir, this.nodes);
    this.appReleases = new AppReleases(cfg.appReleaseDir);
    this.mailbox = new Mailbox(this.store, cfg, this.shifts, this.inbox, deps.foreign ?? noForeignInjector, this.uploads);
    this.artifacts = new Artifacts(this.store, cfg.stateDir, this.mailbox, cfg.auth.appUrl, cfg.artifactOrigin);
    this.decisions = new Decisions(this.store, this.mailbox, cfg);
    // An answer is delivered whatever happens to its record: a start fills in what is missing (backfill).
    this.mailbox.onDecided = (d) => {
      try { if ('ask' in d) this.decisions.recordAsk(this.mailbox.getAsk(d.ask)); else this.decisions.recordGo(d.go); }
      catch (e) { this.store.emit('loop.error', null, { loop: 'decisions.record', error: e instanceof Error ? e.message : String(e) }); }
    };
    this.shifts.askFirst = (project) => this.decisions.askFirst(project);
    this.scheduler = new Scheduler(this.store, cfg, this.shifts, this.mailbox);
    this.shifts.worktreeOk = (id, opts) => this.scheduler.worktreeForSpawn(id, opts);
    this.scheduler.nodes = this.nodes;
    this.mailbox.chatBusy = () => this.scheduler.tooBusy();
    this.shifts.worktreeClosing = (task) => this.scheduler.closing.get(task ?? -1);
    this.scheduler.pollNode = (n) => this.pollNode(n);
    this.night = new Night(this.store, cfg, this.scheduler, this.mailbox, this.inbox, deps.issues);
    this.accounts = new AccountManager(this.store, cfg, this.shifts, this.mailbox, this.inbox, deps.accounts);
    this.codexQuota = new CodexQuota(this.store, cfg, deps.codexLimits);
    this.scheduler.codexBlocked = () => this.codexQuota.blocked();
    this.night.accountsFull = () => this.accounts.allFull();
    this.watchdog = new Watchdog(this.store, cfg, this.shifts, this.mailbox, this.inbox);
    this.rotator = new Rotator(this.store, cfg, this.shifts, this.mailbox);
    this.watchdog.rotator = this.rotator;
    this.watchdog.load = (s) => workerLoad(this, s);
    this.rotator.busy = () => this.scheduler.slots().pressure != null;
    this.rotator.oldCli = (s) => this.modelSwitch.oldCli(s);
    this.watchdog.nodeStatus = async (machine) => {
      const n = this.nodes.get(machine);
      if (!n) return null;
      await this.pollNode(n);
      return n.status;
    };
    setProbeSshDir(cfg.stateDir);
    this.probes = new ProbeRunner(this.store, cfg, this.mailbox, this.inbox);
    this.pusher = new Pusher(this.store, this.inbox, this.auth, cfg, loadOrCreateVapid(cfg.stateDir, cfg.pushContact),
      deps.telegram ?? (cfg.telegramChat ? telegramVia(cfg.telegramCmd, cfg.telegramChat) : null), deps.webPush,
      deps.fcm !== undefined ? deps.fcm : fcmOrOff(join(cfg.stateDir, 'fcm-service-account.json')));
    this.store.onEvent((e) => this.pusher.onEvent(e.type));
    // Commands back on hq's own forks (spawner.ts): the stalls return, so it is said, not quiet.
    onSpawnerDown((why) => this.store.emit('hq.spawner_down', null, { why }));
    // A revoked device's phone stops getting pushes at once, as its socket closes (api.ts).
    this.auth.onRevoke((ids) => { for (const id of ids) { this.pusher.unregisterFcm(id); this.pusher.unsubscribeDevice(id); } });
    // The CDP connection is opened on first use, so an hq with no handoff never touches Chrome.
    this.tab = new TabHandoffs(this.store, this.inbox, this.mailbox, cfg.tab, deps.tabBrowser ?? new CdpTabBrowser(cfg.tab.cdpUrl, tabLog));
    // Its own connection, like the passkeys': it listens to every target Chrome creates, from the first sweep on.
    this.browserTabs = new BrowserTabs({
      store: this.store,
      cdp: deps.tabsCdp ?? new Cdp(cfg.tab.cdpUrl),
      enabled: () => this.automationOn(BROWSER_TABS),
      shiftLive: (id) => { const r = this.store.db.prepare('SELECT state FROM shifts WHERE id = ?').get(id) as { state: string } | undefined; return !r || r.state === 'starting' || r.state === 'live'; },
      held: () => new Set((this.store.db.prepare(`SELECT target_id FROM tab_handoffs WHERE state = 'live'`).all() as { target_id: string }[]).map((r) => r.target_id)),
      log: tabLog,
    });
    // task 3533: signed-in sites renewed once a day, a lost one told to the automation's owner. Its own connection, opened on the first pass.
    this.browserSessions = new BrowserSessions({
      store: this.store,
      cdp: deps.sessionsCdp ?? new Cdp(cfg.tab.cdpUrl),
      enabled: () => this.automationOn(BROWSER_SESSIONS),
      sites: cfg.browserSessions?.sites ?? [],
      tell: (body, id) => {
        const r = this.store.db.prepare(`SELECT key FROM toggles WHERE key LIKE ? ORDER BY key LIMIT 1`).get(`%/${BROWSER_SESSIONS}`) as { key: string } | undefined;
        if (r) this.mailbox.tell({ msg_id: id, from: 'hq', to: r.key.slice(0, -(BROWSER_SESSIONS.length + 1)), priority: 'next', body });
      },
      log: tabLog,
    });
    this.attached = new Promise((r) => { this.nowAttached = r; });
    this.ingest = new Ingest(this, deps.ticketer);
    this.usageFeed = new UsageFeed(this.store);
    this.searcher = new Searcher(this.store);
    this.checkpointer = new Checkpointer(this.store);
    this.freezeWatch = new FreezeWatch(join(cfg.stateDir, 'freeze.json'));
    // After freezeWatch: loopWatch's onBegin marks it.
    this.store.onBg = (what) => this.loopWatch.begin(`bg ${what}`);
    this.home = new Home(this);
    this.memoryFiles = new MemoryFiles(this, deps.memoryRun);
    this.companySync = new CompanySync(this, deps.contractCheck);
    // Any repo's merge: the event may not name the repo, and a round with nothing new is one fetch.
    this.store.onEvent((e) => { if (e.type === 'pr.merged') this.store.bg(this.companySync.sync(), 'company-sync'); });
    this.stallWatch = new StallWatch(this, deps.openFiles);
    this.spinWatch = new SpinWatch(this);
    this.errorWatch = new ErrorWatch(this);
    this.modelSwitch = new ModelSwitch(this, deps.claudeVersion);
    this.watchdog.modelSwitch = this.modelSwitch;
    this.freshConversation = new FreshConversation(this);
    this.pressureWatch = new PressureWatch(this);
    this.memoryLimit = new MemoryLimit(this);
    this.cpuPriority = new CpuPriority(this);
    this.unreservedWatch = new UnreservedWatch(this);
    this.loadWatch = new LoadWatch(this);
    this.costWatch = new CostWatch(this);
    this.catalog = new TaskCatalog(this);
    this.ciWatch = new CiWatch(this);
    this.unidentifiedWatch = new UnidentifiedWatch(this);
    this.codemagicWatch = new CodemagicWatch(this);
    this.diskWatch = new DiskWatch(this);
    this.leftovers = new LeftoversGc(this);
    this.resources = new Resources(this);
    this.shifts.primeRecall = (identity, query) => this.ingest.primeRecall(identity, query);
    this.shifts.domainPage = (project, domain) => this.memoryFiles.domainPage(project, domain);
    this.scheduler.taskContext = async (t) => {
      try {
        return await taskContext({ store: this.store, companyDir: cfg.companyDir,
          recall: (query) => this.ingest.recall({ identity: t.identity ?? 'hq', shift: '', query, limit: 50 }) }, t);
      } catch (e) {
        // Background only: the task starts without it, and the event says so.
        this.store.emit('task.context_failed', t.identity, { id: t.id, error: (e as Error).message });
        return null;
      }
    };
    this.inbox.setNotifier((item) => this.store.bg(this.pusher.notify(item), 'push.notify'));
    // task 986: a fault of the system (an incident, a failed delivery or shift) is the manager's, the moment it comes in.
    // He hears from the manager only what is blocked on him. A fault the error-catcher caught goes there as an ask (mailbox.ask).
    this.inbox.setRouter((item) => {
      if (item.kind === 'ask') return;
      const kind = { incident: 'תקלה', delivery_failure: 'הודעה שלא נמסרה', shift_failure: 'עובד שנפל ולא קם' }[item.kind as string] ?? item.kind;
      const from = item.from_identity && item.from_identity !== this.cfg.managerId ? ` (${pre('מ', this.mailbox.label(item.from_identity))})` : '';
      this.mailbox.tell({ msg_id: `inbox-${item.id}-to-manager`, from: 'hq', to: this.cfg.managerId, kind: 'system', ref: item.ref ?? `inbox-${item.id}`,
        priority: item.urgency === 'urgent' ? 'now' : 'next', urgency: item.urgency,
        body: [`${kind}${from}: ${item.title}`, item.body.slice(0, 2000),
          `זה מגיע אליך ולא ${pre('ל', this.mailbox.names.owner.name)}: תקלות מערכת הן שלך. מעבירים לו רק מה שחסום עליו, כשאלה או בקשת GO.`].filter(Boolean).join('\n\n') });
    }, this.cfg.managerId);
    this.awaiting = new AwaitingBoard(this.store, this.inbox);
    // Whose the card is and who hears "נכשל": the task's opener, else its project's lead, else the manager. One that
    // can't hear it (gone from org.yaml, or a task worker whose task closed) is skipped: the message would bounce
    // back to him as a delivery failure (21/10).
    // The PR's link under the decision: the project's repo from its charter.
    this.awaiting.repoOf = (project, worktree) => repoOfWorktree(readCharter(this.cfg.companyDir, project), worktree);
    this.awaiting.defaultRepoOf = (project) => readCharter(this.cfg.companyDir, project)?.checkouts[0]?.repo ?? null;
    this.awaiting.checkoutsOf = (project) => (readCharter(this.cfg.companyDir, project)?.checkouts ?? []).map((c) => ({ name: c.name, repo: c.repo }));
    this.awaiting.prLinksOf = (id) => recordedTaskPrs(this.store, id);
    const proofDeps: ProofDeps = { store: this.store, retryMs: deps.ghApi ? 0 : undefined, gh: deps.ghApi ?? ghApi,
      held: (t) => this.scheduler.briefHeld(t.id),
      decisions: (t, op) => this.decisions.missing(t.id, op),
      git: async (t, args) => {
        if (!t.machine || t.machine === LOCAL) return runGit(t.worktree!, args);
        const node = this.nodes.get(t.machine);
        if (!node) throw new Error(`no node ${t.machine}`);
        return node.exec(['git', '-C', t.worktree!, ...args].map(q).join(' '), undefined, 30_000);
      },
      prRepo: (t, pr) => this.awaiting.resolvePrRepo(t.id, pr),
      base: (t) => {
        const ch = t.project ? readCharter(this.cfg.companyDir, t.project) : null, repo = repoOfWorktree(ch, t.worktree);
        return { repo, branch: (ch?.checkouts.find((c) => c.repo === repo) ?? ch?.checkouts[0])?.defaultBranch ?? 'main' };
      } };
    this.scheduler.proofAtCall = (task, op, a) => proofAtCall(proofDeps, task, op, a);
    this.scheduler.missingProof = async (task) => {
      try { return await missingProof(proofDeps, task); } catch (e) {
        // A fault in the check itself never keeps a task open; he sees that it was not verified.
        markUnverified(this.store, task.id);
        this.store.emit('task.proof_failed', task.identity, { id: task.id, error: (e as Error).message });
        return null;
      }
    };
    this.live = new LiveWatch(this.store, this.awaiting, (project) => readCharter(this.cfg.companyDir, project)?.live ?? [],
      { git: deps.liveGit, run: deps.liveRun, companyDir: this.cfg.companyDir });
    this.awaiting.openerOf = (t) => [openedBy(t), t.project ? projectLead(this.store, t.project) : null, this.cfg.managerId]
      .find((id): id is string => !!id && id !== OWNER && !!getIdentity(this.store, id)?.active && !this.mailbox.taskClosed(id)) ?? null;
    // #219: "נכשל" on a task's card reaches the opener at once, with no details: if he has any, he writes them in
    // that conversation afterwards, as a message of his own. "בוצע" only takes the task off; nobody is woken for it.
    // #297: "לא רלוונטי" takes it off too, and the opener hears that it was closed as such, not that something broke.
    this.awaiting.onOutcome = (t, itemId, to, outcome) => {
      const o = this.mailbox.names.owner;
      const what = t.awaiting_note ?? t.summary ?? t.title;
      if (outcome === 'irrelevant') {
        this.mailbox.tell({ msg_id: `inbox-${itemId}-irrelevant`, from: OWNER, to, kind: 'answer', ref: `task-${t.id}`, priority: 'next',
          body: `${o.name} ${g(o, 'סגר', 'סגרה')} כ"לא רלוונטי" את מה שחיכה ${g(o, 'לו', 'לה')} במשימה ${t.id} (${t.title}): ${what}\nזה לא דיווח על תקלה: אין מה לתקן. המשימה ירדה מ"מחכה לך".` });
        return;
      }
      this.mailbox.tell({ msg_id: `inbox-${itemId}-failed`, from: OWNER, to, kind: 'answer', ref: `task-${t.id}`, priority: 'now',
        body: `${o.name} ${g(o, 'סימן', 'סימנה')} "נכשל" על משימה ${t.id} (${t.title}): ${what}\nאם יש פרטים, הם יגיעו ${g(o, 'ממנו', 'ממנה')} בהודעה נפרדת. המשימה ירדה מ"מחכה לך".` });
    };
    // task 986: a task to check is a card in the opener's conversation, with a line there that says what to check.
    this.awaiting.onCard = (t, itemId, from) => {
      this.mailbox.tell({ msg_id: `inbox-${itemId}-check`, from: from ?? this.cfg.managerId, to: OWNER, kind: 'tell', ref: `task-${t.id}`, priority: 'next',
        alert_hint: this.conversations.soundedRecently(from) || this.conversations.soundedRecently(t.identity) ? 'eta' : null,
        body: `${t.awaiting === 'verify' ? 'לבדוק לפני שחרור' : 'לבדוק'}: ${t.awaiting_note ?? t.summary ?? t.title}` });
    };
    // A deploy is never his card: its opener bundles what waits in the project into one GO (once per wait).
    this.awaiting.onStuck = (t, to) => {
      this.mailbox.tell({ msg_id: `task-${t.id}-deploy-stuck-${t.awaiting_at}`, from: 'hq', to, kind: 'system', ref: `task-${t.id}`, priority: 'next',
        body: `משימה ${t.id} (${t.title}${t.pr ? `, PR #${t.pr}` : ''}) מוזגה ומחכה לפריסה כבר ${Math.round(DEPLOY_STUCK_MS / 3600_000)} שעות, בלי בקשת GO. `
          + `מאחדים את כל מה שמחכה לפריסה בפרויקט לבקשת GO אחת (request_go). בבקשת GO שמאגדת כמה משימות, ציינו אותן ב-tasks. אם היא כבר נפרסה ו-hq לא ראה: חסר באמנה חלק ב-\`live:\` שמראה מה רץ בפרודקשן, ולקבצים ששום דבר לא פורס (כלים, docs) חלק עם \`sha: none\` (למה היא נשארת: GET /api/deploys/live). עד שיתוקן: \`close_team\` עם \`team: "t${t.id}"\` ו-\`awaiting: "none"\` (ה-\`status\` לא מגיע למשימה סגורה).` });
    };
    this.estimates = new Estimates(this.store);
    this.access = new Access(this, deps.accessRunner);
    this.leases = new Leases(this);
    this.scheduler.heldMb = (m = LOCAL) => this.leases.heldMb(m) + this.leases.waitingMb(m);
    this.scheduler.runsHeldMb = (m) => this.leases.runsHeldMb(m);
    this.scheduler.runsWaitMs = (m) => this.leases.queueMs(m);
    this.scheduler.shiftsMb = (m, ids) => this.resources.shiftsMb(m, ids);
    this.shifts.on('ended', (row) => this.leases.releaseShift(row.id));
    // A shift that ended (and a closed task's, whose shift ends with it) leaves no tab behind: its tabs close now, not in a minute.
    this.shifts.on('ended', () => { if (this.browserTabs.watching) this.store.bg(this.browserTabs.sweep(), 'browser-tabs'); });
    this.night.estimates = this.estimates;
    this.scheduler.onTaskDone = (id) => { this.estimates.cancelForTask(id); this.awaiting.followUpDone(id); this.store.db.prepare('UPDATE tasks SET owner_done_at = COALESCE(owner_done_at, ?) WHERE id = ? AND for_owner = 1').run(this.store.now(), id); };
    this.scheduler.onTaskFrozen = (id, by) => this.estimates.freezeForTask(id, by);
    this.wakes = new Wakes({ store: this.store, mailbox: this.mailbox, tz: () => this.timeZone(), restWakeMs: this.cfg.timers.restWakeMs, restWakes: this.cfg.timers.restWakes,
      get managerId() { return cfg.managerId; }, suspended: (id) => this.scheduler.suspensions.heldFor(id) != null, ciWaiting: (task) => this.ciWatch.waiting(task), estimateReminder: (id) => this.estimates.reminder(id, this.timeZone(), this.mailbox.names.owner.name) });
    this.scheduler.onTaskRested = (id) => { this.wakes.onRest(id); };
    // A CronCreate or ScheduleWakeup the worker called, turned by the hook into a wake here (packages/hooks/src/wake.ts).
    this.shifts.on('wakeHook', (row, payload) => { this.wakes.fromHook(row.identity, payload); });
    // First in every sweep, apart from the rest of it: a step that throws there does not hold back a worker's wake.
    // A worker's wake is its commitment, not an automation of hq's: it is sent with the scheduler off too, and at night.
    // A shift Claude refused for quota mid-work (task 3396): who depends on it hears, its wakes go again, and it goes on
    // once an account is open. Before the wakes: what it did not handle reaches it in the same minute as a wake that goes again.
    this.quotaStops = new QuotaStops({ store: this.store, accounts: this.accounts, shifts: this.shifts, mailbox: this.mailbox, wakes: this.wakes,
      get managerId() { return cfg.managerId; }, tz: () => this.timeZone() });
    this.ownerWhenFull = new OwnerWhenFullWatch({ store: this.store, cfg, accounts: this.accounts, mailbox: this.mailbox, inbox: this.inbox,
      probes: this.probes, tz: () => this.timeZone() });
    this.scheduler.onWakes = () => {
      try { this.quotaStops.sweep(); } catch (e) { this.store.emit('quota.sweep_failed', null, { error: (e as Error).message }); }
      this.wakes.sweep({ hq: this.store.toggle('scheduler') });
    };
    this.scheduler.onSweep = () => {
      if (!this.store.toggle('scheduler')) return;
      this.estimates.remind((to, msg_id, body, fyi) => { this.mailbox.tell({ msg_id, from: 'hq', to, kind: 'system', priority: 'next', fyi, body }); }, this.timeZone(),
        (id) => { const m = getIdentity(this.store, id)?.reports_to ?? this.cfg.managerId; return m === 'owner' || m === id ? null : m; }, this.mailbox.names.owner.name);
    };
    this.conversations = new Conversations(this.store, (id, row) => this.conversationTitle(id, row));
    this.conversations.setAlert((m) => this.store.bg(this.pusher.notifyMessage(m), 'push.message'));
    this.pusher.titleOf = (id) => this.conversationTitle(id);
    this.shifts.on('delta', (row, ev) => this.store.publish('engine.delta', row.identity, { shift: row.id, ...ev }));
    // A Codex task worker out of quota mid-task (codex-quota.ts): the opener hears it once per task, and it stays on Codex.
    // A fresh shift of a task worker may carry no task id: its task is found by the identity (like shifts.codexTask).
    this.shifts.on('codexLimit', (row, text) => {
      type T = { id: number; ref: string | null; title: string; project: string | null; labels: string };
      const t = (row.task_id != null
        ? this.store.db.prepare('SELECT id, ref, title, project, labels FROM tasks WHERE id = ?').get(row.task_id)
        : this.store.db.prepare(`SELECT t.id, t.ref, t.title, t.project, t.labels FROM tasks t JOIN identities i ON i.id = t.identity
            WHERE t.identity = ? AND i.team_kind = 'task' ORDER BY t.updated_at DESC LIMIT 1`).get(row.identity)) as T | undefined;
      if (!t) return;
      // Once per task per Codex week: another week's limit on the same task is news again.
      const reset = this.codexQuota.state()?.resetsAt;
      const week = reset != null && reset > this.store.now() ? reset : 'unknown';
      const msgId = `task-${t.id}-codex-limit-${week}`;
      if (this.mailbox.get(msgId)) return;
      this.store.bg(this.codexQuota.refresh(), 'codex-quota.refresh');
      const to = openedBy(t) ?? (t.project ? projectLead(this.store, t.project) : undefined) ?? this.cfg.managerId;
      this.store.emit('codex.limit', row.identity, { task: t.id, shift: row.id, text: text.slice(0, 300) });
      this.mailbox.tell({ msg_id: msgId, from: 'hq', to, priority: 'next',
        body: `משימה ${t.ref ?? `#${t.id}`} (${t.title}) נעצרה באמצע: מכסת Codex נגמרה. היא לא עברה ל-Claude. `
          + `העבודה שלה נשארה בענף וב-worktree. אם להמשיך על Claude, סוגרים אותה (\`close_team\`) ופותחים משימה חדשה בלי \`engine\` שממשיכה מהענף.` });
    });
    // Auto mode: the worker stopped after a blocked action and told nobody. Fixed id: a replayed frame tells once.
    this.shifts.on('deniedStop', (row, text, seq, ended) => {
      const t = workerTask(this.store, row.identity, row.task_id);
      const msgId = t && `task-${t.id}-denied-${row.id}-${seq}`;
      if (!t || !msgId || t.permission_mode !== 'auto' || t.state === 'done' || this.mailbox.get(msgId)) return;
      const what = text.split('\n')[0]!;
      markStuck(this.store, t.id, `נעצר אחרי פעולה שנחסמה: ${what.slice(0, 200)}`);
      this.store.emit('task.stuck', row.identity, { id: t.id, shift: row.id, reason: text });
      this.mailbox.tell({ msg_id: msgId, from: 'hq', kind: 'system', priority: 'next',
        to: openedBy(t) ?? (t.project ? projectLead(this.store, t.project) : undefined) ?? this.cfg.managerId,
        body: `Task ${t.ref ?? `#${t.id}`} (${t.title}) is stuck: ${row.identity} runs in auto permission mode, an action was blocked, and its ${ended ? `process ended (${ended})` : 'turn ended'} without a report.${ended ? ' hq may start it again by itself.' : ''} The last block:\n${text}\n`
          + `If the action is approved, tell ${row.identity} so and name the exact action. If not, tell it how to go on, or close the task.` });
    });
    this.shifts.on('launchFailed', (identity, shiftId, err) => {
      this.store.emit('shift.launch_failed', identity, { shift: shiftId, error: err.message });
    });
  }

  /** The company's time zone, org.yaml `timezone` (#121). Everything that knows what hour it is for him reads this,
   *  and a worker's `eta_at` and `wake_at` without a zone are read in it too (#301): the workers write on his clock. */
  timeZone(): string { return readTimeZone(this.cfg.companyDir); }

  /** For the app: the zone, its offset now and its offsets around now. */
  clock() { return clockOf(this.timeZone(), this.store.now()); }

  board() {
    return this.memo('board', () => {
      const all = board(this.store, Math.max(this.cfg.timers.livenessMs * 3, UNANSWERED_SHOWN_MS), this.timeZone(), this.tones());
      const finished = this.mailbox.finished(all.filter((b) => b.status === 'done').map((b) => b.id));
      return all.map((b) => ({ ...b, finished: finished.get(b.id) ?? null }));
    });
  }

  /**
   * Task 2287: one /api/home asked for the board three times over (its refs, the default recipe, the facts), and each
   * board reads every worker. Inside `oneRead`, the board and the open tasks are built once and shared; outside it
   * every call reads fresh, as code that writes and then reads the board expects.
   */
  private memos: Map<string, unknown> | null = null;
  oneRead<T>(fn: () => T): T {
    if (this.memos) return fn();
    this.memos = new Map();
    try { return fn(); } finally { this.memos = null; }
  }
  private memo<T>(key: string, make: () => T): T {
    if (!this.memos) return make();
    if (!this.memos.has(key)) this.memos.set(key, make());
    return this.memos.get(key) as T;
  }

  /** org.yaml's tones, read at most once a minute: the board is asked for on every refresh. */
  private toneCache: { at: number; tones: ReturnType<typeof listTones> } | null = null;
  private tones() {
    const now = Date.now();
    if (!this.toneCache || now - this.toneCache.at > 60_000) this.toneCache = { at: now, tones: listTones(this.cfg.companyDir) };
    return this.toneCache.tones;
  }

  /** "בעבודה ובתור" (#128): every task not done, with who opened it, who is on it and why it waits. */
  openTasks(b?: ReturnType<Hq['board']>) {
    const make = () => openTasks(this.store, this.scheduler, b ?? this.board(), (why) => this.resources.busy(undefined, why), this.timeZone());
    return b ? make() : this.memo('openTasks', make);
  }

  teams() {
    // A project's team shows the owner's name for the project (org.yaml `projects[].name`), or null.
    const names = new Map(this.projects().map((p) => [p.id, p.name]));
    const t = new Map<string, { id: string; name: string | null; kind: string | null; project: string | null; members: string[] }>();
    for (const i of listIdentities(this.store)) {
      const key = i.team ?? 'none';
      const name = i.team_kind === 'project' && i.project ? names.get(i.project) ?? null : null;
      if (!t.has(key)) t.set(key, { id: key, name, kind: i.team_kind, project: i.project, members: [] });
      t.get(key)!.members.push(i.id);
    }
    return [...t.values()];
  }

  /** "קרן · מפתחת · voice-bot": the worker, its title, and the project its team works on when the title doesn't say it. */
  conversationTitle(id: string, row?: IdentityRow | null): string {
    const i = row === undefined ? getIdentity(this.store, id) : row;
    if (!i) return id;
    const project = i.team_kind === 'project' && i.project ? this.projectName(i.project) : null;
    const title = i.title && project && !i.title.includes(project) ? `${i.title} · ${project}` : i.title || project || '';
    return title ? `${i.name} · ${title}` : i.name;
  }

  /** org.yaml is read at most once a minute for names: a list of every conversation asks once per row. */
  private projectNames: { at: number; names: Map<string, string | null> } | null = null;
  projectName(id: string): string {
    const now = Date.now();
    if (!this.projectNames || now - this.projectNames.at > 60_000) {
      this.projectNames = { at: now, names: new Map(this.projects().map((p) => [p.id, p.name])) };
    }
    return this.projectNames.names.get(id) ?? id;
  }

  /** The projects in org.yaml with their charter status (the board's filter, APP-SPEC §4.5). */
  projects() { return listProjects(this.cfg.companyDir); }

  identityExists(id: string): boolean { return !!getIdentity(this.store, id); }

  private orgWas: OrgDefaults;
  /** org.yaml and the charters' probes as they are on the disk now. `live`: hq is running (company-sync.ts), not starting. */
  reloadContract(opts: { live?: boolean } = {}): void {
    this.orgWas = followOrg(this.cfg, this.orgWas);
    syncOrg(this.store, this.cfg.companyDir, this.cfg.capacity.residents, this.cfg.managerId);
    this.toneCache = null;
    this.projectNames = null;
    renameTaskWorkers(this.store);
    this.probes.reload(opts);
    if (opts.live && !this.cfg.codexLean) this.scheduler.wakeNewLeads();
  }

  private every(ms: number, name: string, fn: () => unknown): void {
    let running = false;
    const t = setInterval(async () => {
      if (running) return;
      running = true;
      const done = this.loopWatch.begin(`loop ${name}`);
      try { await fn(); } catch (e) { this.store.emit('loop.error', null, { loop: name, error: (e as Error).message }); }
      finally { running = false; done(); }
    }, ms);
    t.unref();
    this.timers.push(t);
  }

  /** A start that has not ended, or failed: the port already answers, /health does not say ok yet. */
  starting = false;

  async start(opts: { listen?: boolean; timers?: boolean } = {}): Promise<void> {
    this.starting = true;
    if (this.cfg.codexLean && this.store.getMeta('codex.lean_active') !== '1') this.store.setMeta('codex.lean_since', String(this.store.now()));
    this.store.setMeta('codex.lean_active', this.cfg.codexLean ? '1' : '0');
    // The company's own probe kinds (probe-kit.ts), before the charters are read: a probe of a kind not loaded is unsupported, and told.
    registerProbeKinds([backupKind, tlsExpiryKind, tlsValidKind]);  // the engine's own kinds on the same hooks (backup-probe.ts, tls-expiry.ts, tls-valid.ts)
    const pk = await loadProbeKinds(this.cfg.probeKindsDir ?? probeKindsDir(this.cfg.stateDir, this.cfg.companyDir));
    if (pk.kinds.length || pk.ownerWhenFull.length || pk.errors.length) this.store.emit('probes.kinds', this.cfg.monitoringLeadId, { ...pk, ownerWhenFull: pk.ownerWhenFull.map((r) => r.probe) });
    this.ownerWhenFull.rules = pk.ownerWhenFull;
    for (const e of pk.errors) console.warn(`[hq] probe kinds: ${e.file}: ${e.error}`);
    this.reloadContract();
    for (const e of pk.errors) this.ownerWhenFull.broken(`load-${e.file}`, `${e.file} בתיקיית הבדיקות של החברה לא נטען: ${e.error}. בדיקות או כללים שמוגדרים בו לא פועלים עד שיתוקן וייפרס${pk.ownerWhenFull.length ? '' : `, ותקלות לא יגיעו ${pre('ל', this.mailbox.label('owner'))} כשהמכסה נגמרת`}.`);
    applyWorkSettings(this.store, this.cfg);
    this.accounts.sync();
    // The identity check runs once at start for every account (no inference; profile + cached oauthAccount).
    for (const a of this.accounts.rows()) this.store.bg(this.accounts.verify(a.name), 'accounts.verify');
    // From here the app reads: nothing of the rest is what a read waits for (once the port opened 3 minutes after the
    // process, behind the nodes and the first fill). What writes waits for `attached` (startApi).
    if (opts.listen !== false) await this.openApi();
    // The nodes' health while the shifts here reattach, and before theirs: the first fill already knows what room they have.
    const nodes = this.pollNodes();
    await this.shifts.reattachAll((s) => s.machine === 'local');
    await nodes;
    await this.shifts.reattachAll((s) => s.machine !== 'local');
    if (!this.cfg.codexLean) await this.shifts.restoreLost(this.watchdog.procCheck);
    this.store.bg(this.ingest.drainPendingTickets(), 'open_ticket.drain');
    this.ingest.resumePendingDone();
    // #219: what waited on him before this version (and anything a crash left half-done) gets its card now.
    this.store.bg(this.awaiting.sweep(), 'awaiting.sweep');
    this.awaiting.backfillPrRepos();
    try { this.decisions.backfill(); } catch (e) { this.store.emit('loop.error', null, { loop: 'decisions.backfill', error: e instanceof Error ? e.message : String(e) }); }
    this.store.emit('hq.started', null, { pid: process.pid });
    this.reportFreeze();
    // task 986: a fault caught while the card was still his goes to the manager, as a new one does.
    this.mailbox.caughtFaultsToManager();
    this.mailbox.tellOldUnread((ts) => dateOf(ts, this.timeZone()));
    this.nowAttached();
    // mcp-company and hooks write here (company-api.ts); 0600 socket, no token.
    if (opts.listen !== false) this.ingestServer = await startIngestSocket(this.ingest, join(this.cfg.stateDir, 'hq.sock'), (w) => this.loopWatch.begin(w));
    if (opts.timers !== false) {
      this.icons.live = true;
      const T = this.cfg.timers;
      timeStatements(this.store.db, (sql, ms) => this.loopWatch.statement(sql, ms));
      this.loopWatch.start();
      // The usage card's first read of the log, on its own thread: ready before the app that reconnects asks for it.
      void this.usageFeed.warm();
      this.checkpointer.start();
      // Armed only from here: the start above (migrations, reattaching shifts) may be long, and it is not a freeze.
      this.freezeWatch.start(() => this.freezeArmed());
      this.every(1_000, 'conversation-alerts', () => this.conversations.flush());
      this.every(60_000, 'artifact-expiry', () => this.artifacts.sweep());
      this.every(30_000, 'owner-completions', () => ownerCompletions(this.store, this.mailbox));
      this.every(60_000, 'upload-expiry', () => this.uploads.sweep());
      this.every(5_000, 'mailbox', () => this.mailbox.sweep());
      if (this.nodes.list.length) this.every(30_000, 'nodes', () => this.pollNodes());
      this.every(5_000, 'spool', () => this.shifts.collectSpools());
      this.every(T.watchdogMs, 'watchdog', async () => { await this.watchdog.sweep(); await this.shifts.releaseEnded(); this.modelSwitch.written(); await this.freshConversation.sweep(); });
      // Not awaited: one worker that answers late does not hold back the questions to the others.
      this.every(T.livenessMs, 'liveness', () => { this.store.bg(this.shifts.pingAll(), 'liveness'); });
      this.every(T.schedulerMs, 'scheduler', async () => {
        await this.scheduler.sweep();
        if (!this.cfg.codexLean) { await this.night.sweep(); this.home.watchAsked(); }
        await this.awaiting.sweep();
        this.inbox.returnStale((i) => this.mailbox.returnToManager(i));
      });
      this.every(5_000, 'probes', () => this.probes.tick());
      // On its own timer: a probe's round that hangs doesn't hold it back.
      this.every(15_000, 'owner-when-full', () => this.ownerWhenFull.sweep());
      // task 1476: "מחכה לפריסה" clears by what production runs (the charters' `live:`), now and every 30 minutes.
      this.store.bg(this.live.tick(), 'live.tick');
      this.every(LIVE_EVERY_MS, 'live', () => this.live.tick());
      // reserve (leases.ts): the ceiling of a class, a company-run that stopped answering, a place nobody takes; then whoever waits is served.
      this.every(5_000, 'leases', () => this.leases.sweep());
      this.every(30_000, 'push', () => this.pusher.sweepUnacked());
      // A handoff link never outlives its 10 minutes, and never leaves a phone viewport on a tab.
      this.every(15_000, 'tab', () => this.tab.sweep());
      this.store.bg(this.tab.clearStale(), 'tab.clearStale');
      // task 2223: the shared Chrome's tabs, by owner. Off (org.yaml) = recorded, nothing closed.
      if (this.cfg.tab.cdpUrl) this.every(60_000, 'browser-tabs', () => this.browserTabs.sweep());
      if (this.cfg.tab.cdpUrl) {
        this.every(3600_000, 'browser-sessions', () => this.browserSessions.tick());
        // The first pass soon after a start, not an hour later: an hq restarted more often than hourly would never refresh.
        const first = setTimeout(() => void this.browserSessions.tick(), 120_000);
        first.unref();
        this.timers.push(first);
      }
      // Passkeys the server answers itself (tab/passkeys.ts). The timer also covers a Chrome that was down at start.
      if (this.cfg.tab.passkeys) {
        this.passkeys = new PasskeyVault(join(this.cfg.stateDir, 'passkeys.json'), this.cfg.tab.cdpUrl, tabLog);
        this.store.bg(this.passkeys.coverAll(), 'passkeys.cover');
        this.every(30_000, 'passkeys', () => this.passkeys!.coverAll());
      }
      // B.7: quota per account every 10 minutes (get_usage, no inference) + the identity check again.
      this.every(T.accountsMs, 'accounts', async () => {
        // Off: an "all full" item left open closes quietly (accounts.watchFull), nothing else runs.
        if (!this.store.automationOn('accounts')) { this.accounts.watchFull(); return; }
        for (const a of this.accounts.rows()) if (a.config_dir && a.health !== 'needs_login') await this.accounts.verify(a.name);
        await this.accounts.refresh();
      });
      // Codex's weekly quota (codex-quota.ts): the home's row, and the guard on new Codex tasks. First read right away.
      this.every(T.accountsMs, 'codex-quota', async () => { await this.codexQuota.refresh(); });
      this.store.bg(this.codexQuota.refresh(), 'codex-quota.refresh');
      // #115: `remember` with `file` → the rolling memory PR (memory-files.ts), when enough waits or long enough.
      this.every(10 * 60_000, 'memory-files', () => this.memoryFiles.sweep());
      // A merged contract change reaches new shifts (company-sync.ts): at start, after a merge hq sees, and every few minutes.
      this.store.bg(this.companySync.sync(), 'company-sync');
      this.every(COMPANY_SYNC_EVERY_MS, 'company-sync', () => this.companySync.sync());
      // #153: a project standing still with work open wakes its lead, and then the manager.
      this.every(60_000, 'stall-watch', () => this.stallWatch.sweep());
      // error-catcher: the errors he sees, one item each for him to approve (error-watch.ts).
      this.every(30_000, 'error-catcher', () => this.errorWatch.sweep());
      // task-297: a p0 task held back for memory or load for 10 minutes → one incident for him, with the top processes.
      this.every(30_000, 'pressure-watch', () => this.pressureWatch.sweep());
      // #59: a worker's memory limit follows the room on this machine; one that is throttled anyway hears it.
      this.every(MEMORY_LIMIT_EVERY_MS, 'memory-limit', () => this.memoryLimit.sweep());
      // task-82: the leads' shifts before the other shifts, and builds, containers and workers' stray browsers after them all.
      this.every(CPU_PRIORITY_EVERY_MS, 'cpu-priority', () => this.cpuPriority.sweep());
      // resources stage 3: a consumer no project owns holding a lot of memory for an hour → one item for him.
      this.every(60_000, 'unidentified-watch', () => this.unidentifiedWatch.sweep());
      // task-1192: Codemagic's macOS minutes this month, once a day; past 400, 800 and 1,500 → one message to him.
      this.every(10 * 60_000, 'codemagic-minutes', () => this.codemagicWatch.sweep());
      // task-382: the disk at 80% → scripts/disk-clean.mjs now; at 92% after it → one urgent item with the biggest consumers.
      this.every(5 * 60_000, 'disk-watch', () => this.diskWatch.sweep());
      // Worktrees no task holds (workers open their own), a task's close that keeps failing, copies of hq.db. The worktrees on the nodes too.
      this.every(60 * 60_000, 'leftovers-gc', () => Promise.all([this.leftovers.sweep(), this.leftovers.sweepNodes()]));
      // resources stage 1: disk, memory, cgroups and docker of each machine, by project (reads a node only while its poll says it is up).
      this.every(SAMPLE_EVERY_MS, 'resources', () => this.resources.sample());
      // task-2479: a shift or a scope with no lease over 3 cores (1.5 on a machine over its maxLoad), 16 running threads or 4GB for a minute → it hears; 2 minutes
      // more on CPU → its CPU weight goes down; 5 calm minutes → back. Twice a reading, so none is missed (unreserved-watch.ts).
      this.every(SAMPLE_EVERY_MS / 2, 'unreserved-watch', () => this.unreservedWatch.sweep());
      this.every(SAMPLE_EVERY_MS / 2, 'load-watch', () => this.loadWatch.sweep());
      this.every(60_000, 'cost-watch', () => this.costWatch.sweep());
      // task-144: the checks of a PR its worker waits for ended, or will not → one message to the worker.
      this.every(CI_WATCH_EVERY_MS, 'ci-watch', () => this.ciWatch.sweep());
      this.every(T.backupMs, 'backup', async () => {
        // Task 1547: the probe results leave the log whatever the backup does (off, or failing): they are what grew hq.db.
        // Task 2287: so do the tools' hooks and everything past the month, which waited on a backup that succeeded.
        await this.store.pruneProbeEvents();
        await this.store.pruneHookEvents();
        // Task 2361: a worker's turns after a week.
        await this.store.pruneEngineEvents();
        await this.store.pruneEvents();
        this.store.bg(this.store.foldTurnCache(), 'turn_cache.fold'); // on its own: it must not delay or stop the backup
        await this.probes.prune();
        await this.resources.prune();
        if (!this.store.toggle('backup')) return;
        await backupOnce(this.store, join(this.cfg.stateDir, 'backups'), this.cfg.backups, { isolate: true });
      });
      // First quota read right away, so placement doesn't wait 10 minutes for numbers.
      if (this.store.automationOn('accounts')) this.store.bg(this.accounts.refresh(), 'accounts.refresh');
      // A lead that was added to org.yaml and never ran wakes now, not on the first message it happens to get (#68).
      this.scheduler.wakeNewLeads();
      await this.scheduler.sweep();
    }
    this.starting = false;
  }

  /** Resolves once the shifts of before are held again (or known lost): what writes to hq waits for it (startApi). */
  readonly attached: Promise<void>;
  private nowAttached!: () => void;

  private async openApi(): Promise<void> {
    this.api = await startApi(this, loadOrCreateToken(this.cfg.stateDir), this.cfg.host, this.cfg.port,
      loadOrCreateToken(this.cfg.stateDir, ACCOUNTS_KEY_FILE));
    this.store.emit('hq.listening', null, { after_ms: Math.round(process.uptime() * 1000) });
    if (this.cfg.healthListen) this.healthServer = await this.startHealthListener(this.cfg.healthListen);
    if (this.cfg.tab.listen) {
      const i = this.cfg.tab.listen.lastIndexOf(':');
      this.tabServer = await startTabServer(this.tab, this.cfg.tab.listen.slice(0, i), Number(this.cfg.tab.listen.slice(i + 1)), tabLog);
    }
  }

  /**
   * Memory and load of every node whose switch is on or that still runs shifts. A node that stops answering (or comes
   * back) is an event, and the manager hears of it once while shifts or the switch depend on it (no false quiet).
   */
  async pollNodes(): Promise<void> {
    await Promise.all(this.nodes.list.map((n) => this.pollNode(n)));
  }

  /** One node's poll (pollNodes, and the scheduler right before a start there, #224). Polls of one node at once share one. */
  pollNode(n: RemoteNode): Promise<void> {
    const name = n.def.name;
    let p = this.polling.get(name);
    if (!p) {
      p = this.pollNodeOnce(n).finally(() => this.polling.delete(name));
      this.polling.set(name, p);
    }
    return p;
  }

  private polling = new Map<string, Promise<void>>();

  private async pollNodeOnce(n: RemoteNode): Promise<void> {
    const name = n.def.name;
    const running = (this.store.db.prepare(`SELECT COUNT(*) n FROM shifts WHERE state IN ('starting','live') AND machine = ?`).get(name) as { n: number }).n;
    // Switched off, and nothing of ours left there (no shift, no open task with its worktree there): leave it alone.
    const placed = this.store.db.prepare(`SELECT 1 FROM tasks WHERE machine = ? AND (state != 'done' OR worktree IS NOT NULL) LIMIT 1`).get(name);
    if (!this.store.toggle(nodeToggle(name)) && !running && !placed) { if (n.connected) n.close(); n.status = null; return; }
    const was = n.status?.up;
    const st = await n.poll(this.store.now());
    if (was === st.up || (was === undefined && st.up)) return;
    this.store.emit(st.up ? 'node.up' : 'node.down', null, { node: name, error: st.error, running });
    // A laptop that sleeps with nothing of ours running is its everyday, not news.
    if (!st.up && (running || !n.def.portable)) {
      this.mailbox.tell({ msg_id: `node-down-${name}-${this.store.now()}`, from: 'hq', to: this.cfg.managerId, priority: 'next',
        body: `אין חיבור מכאן לשרת ${name} (${st.error ?? 'בלי פרטים'}). ייתכן שנפלה הרשת של hq עצמו. ${running ? `${running} משמרות רשומות שם. ה-watchdog לא יסמן אותן כמתות לפני ${NODE_AWAY_MS / 60_000} דקות בלי חיבור. ` : ''}משימות חדשות לא יוצאות אליו עד שיחזור. כיבוי: המתג \`${nodeToggle(name)}\` באוטומציות.` });
    }
  }

  get port(): number | null { return this.api?.port ?? null; }
  get tabPort(): number | null { return this.tabServer?.port ?? null; }

  /** Optional second listener that serves only GET /health — for the ci-host heartbeat, nothing else exposed. */
  private startHealthListener(spec: string): Promise<Server> {
    const i = spec.lastIndexOf(':');
    const host = spec.slice(0, i), port = Number(spec.slice(i + 1));
    const s = createServer((req, res) => {
      if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
        const h = health(this);
        res.writeHead(h.ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify(h));
      } else { res.writeHead(404); res.end(); }
    });
    return new Promise((resolve, reject) => { s.once('error', reject); s.listen(port, host, () => resolve(s)); });
  }

  /** Runtime switch: preserve sessions/tasks and park the idle workers of the previous provider. */
  async setCodexLean(enabled: boolean): Promise<void> {
    if (this.mailbox.deliveryPaused) throw new Error('החלפת מצב כבר מתבצעת');
    if (enabled === this.cfg.codexLean) return;
    const owned = this.shifts.active().filter((s) => s.kind !== 'foreign');
    if (owned.some((s) => s.in_turn || s.long_tool || s.state === 'starting') || this.mailbox.leanBusy()) {
      throw new Error('יש עובד פעיל; אפשר להחליף מצב אחרי שיסיים');
    }
    this.mailbox.deliveryPaused = true;
    this.shifts.suspendStarts = true;
    try {
      for (const row of owned) await this.shifts.stop(row.id, 'provider_change', row.started_at);
      if (enabled) this.store.setMeta('codex.lean_since', String(this.store.now()));
      this.cfg.codexLean = enabled;
      this.store.setToggle('codex/lean', enabled, true);
      this.store.setMeta('codex.lean_active', enabled ? '1' : '0');
      this.store.emit('codex.lean', null, { enabled });
    } finally {
      this.shifts.suspendStarts = false;
      this.mailbox.deliveryPaused = false;
    }
  }

  /** An automation of org.yaml, by its id under whichever identity holds it: on only when it is written there and switched on. */
  automationOn(id: string): boolean {
    const r = this.store.db.prepare(`SELECT key FROM toggles WHERE key LIKE ? ORDER BY key LIMIT 1`).get(`%/${id}`) as { key: string } | undefined;
    return !!r && this.store.toggle(r.key);
  }

  /** The identity whose org.yaml automations hold `freeze-watch`; null = no such automation. */
  private freezeOwner(): string | null {
    const r = this.store.db.prepare(`SELECT key FROM toggles WHERE key LIKE ? ORDER BY key LIMIT 1`).get(`%/${FREEZE_AUTOMATION}`) as { key: string } | undefined;
    return r ? r.key.slice(0, -(FREEZE_AUTOMATION.length + 1)) : null;
  }

  private freezeArmed(): boolean {
    return this.automationOn(FREEZE_AUTOMATION);
  }

  /** The last hq froze and was killed (freeze-watch.ts): one urgent item for him, from the automation's owner. Freezing again
   *  while it is open (a machine still thrashing) updates it with the count: one item, not one per restart. */
  private reportFreeze(): void {
    const r = this.freezeWatch.takeReport();
    if (!r) return;
    this.store.emit('hq.freeze', null, r);
    const owner = this.freezeOwner();
    if (!owner) return;
    const tz = this.timeZone();
    // The count is kept, not derived from timestamps: the item and the first event are written a moment apart.
    const open = this.store.db.prepare(`SELECT 1 FROM inbox WHERE kind = 'incident' AND ref = ? AND state = 'open' LIMIT 1`).get(FREEZE_REF);
    if (open) {
      const times = Math.max(1, Number(this.store.getMeta(FREEZE_COUNT) ?? 1)) + 1;
      this.store.setMeta(FREEZE_COUNT, String(times));
      this.inbox.updateByRef('incident', FREEZE_REF, freezeItem(r, (ms) => hhmm(ms, tz), times));
      return;
    }
    this.store.setMeta(FREEZE_COUNT, '1');
    const { title, body } = freezeItem(r, (ms) => hhmm(ms, tz));
    this.inbox.add({ kind: 'incident', urgency: 'urgent', from_identity: owner, ref: FREEZE_REF, dedupe_key: `freeze-${r.at}`, title, body });
  }

  async stop(): Promise<void> {
    await this.freezeWatch.stop();
    await this.usageFeed.stop();
    // What waited on these fails now. A thread in the middle of a long read ends only after it, so that is waited for last.
    const threads = Promise.allSettled([this.searcher.stop(), this.probes.stop(), this.ingest.recaller.stop()]);
    this.loopWatch.stop();
    this.pusher.stop();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.accounts.stop();
    await this.api?.close();
    await this.tabServer?.close();
    this.tab.browser.close?.();
    this.passkeys?.close();
    this.browserTabs.close();
    this.browserSessions.close();
    await new Promise<void>((r) => (this.healthServer ? this.healthServer.close(() => r()) : r()));
    if (this.ingestServer) { this.ingestServer.closeAllConnections(); await new Promise<void>((r) => this.ingestServer!.close(() => r())); }
    // Shift-hosts are separate units and keep running across hq restarts (B.5): only drop our sockets.
    await this.ingest.drain();
    await this.shifts.drain();
    this.shifts.closeAll();
    // After closeAll: until then a frame of an error result can still hold a new one during the waits above.
    this.mailbox.stop();
    this.nodes.close();
    await this.uploads.drain();
    await this.artifacts.drain();
    await this.checkpointer.stop();
    this.store.close();
    await threads;
  }
}

export { loadForeignInjector };
