import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { AUTO_COMPACT_WINDOW, type IdentityId, type ShiftId } from '@company/shared';

export interface ShiftSpec {
  identity: IdentityId;
  shift: ShiftId;
  /** Deterministic session id (uuidv5). */
  sessionId: string;
  /** true: --resume <sessionId>; false: --session-id <sessionId>. */
  resume: boolean;
  cwd: string;
  model?: string;
  effort?: string;
  /** L0 + consolidated L1 file (B.3). */
  appendSystemPromptFile?: string;
  /** Path of the generated mcp config (company + browser). */
  mcpConfigFile?: string;
  /** Path of the generated --settings file. */
  settingsFile: string;
  /** Account token (B.7); absent = the CLI's own login. */
  oauthToken?: string;
  /** The file it came from (shift-host --oauth-token-file): COMPANY_OAUTH_TOKEN_FILE, for a `claude` the shift runs
   *  itself (bin/claude, task 2470). */
  oauthTokenFile?: string;
  /** Managed config dir of a second account (B.7, issue #25); absent = the CLI's own ~/.claude login. */
  configDir?: string;
  /** Extra env for the child (COMPANY_* is filled in by the adapter). */
  env?: Record<string, string>;
  stateRoot: string;
  claudeBin?: string;
  provider?: 'claude' | 'codex';
  codexBin?: string;
  codexModel?: string;
  /** `task`: a Codex task worker (open_team engine codex): task instructions, no browser. Absent = codex/lean continuity. */
  codexMode?: 'task';
  /** Codex: command prefix of the hooks CLI (SettingsInput.hookCommand). Codex does not start without it. */
  hookCommand?: string;
  /** Codex task: the Claude model of the independent review (hq config `engine.model`). Absent = the CLI's default. */
  reviewModel?: string;
  /** Claude: `auto` = Claude Code's classifier checks each action. Absent = bypassPermissions. */
  permissionMode?: 'auto';
  /** Claude: the worker has a task, so its step list is on (CLAUDE_CODE_ENABLE_TODO_TOOLS; off by default on Opus 5.6). */
  steps?: boolean;
  extraArgs?: string[];
}

/** Hook events we register; all are `command` hooks that spool and exit 0 (B.5). */
export const SPOOLED_HOOK_EVENTS = [
  'SessionStart', 'Stop', 'PreCompact', 'PostCompact', 'SessionEnd', 'Notification',
  'PostToolUse',
] as const;

/** Tools the PreToolUse hook sees: the guard's (hooks guard.ts GUARD_MATCHER) and the in-session timers it turns into a
 *  wake in hq (hooks wake.ts WAKE_TOOLS), and the messages that may name a server (hooks server-card.ts CARD_TOOLS). Kept here so the adapter needs no hooks import. */
export const PRE_TOOL_USE_MATCHER = 'Write|Edit|NotebookEdit|Bash|CronCreate|ScheduleWakeup|mcp__company__tell|mcp__company__ask|mcp__company__open_team|mcp__company__request_access';

export interface SettingsInput {
  /** Command prefix that runs the hooks CLI, e.g. `node /abs/packages/hooks/src/cli.ts`. */
  hookCommand: string;
  /** PermissionRequest command hooks (B.3: the owner's permission-authority.mjs). */
  permissionRequestCommands?: string[];
  /** PostToolUse matcher for spooling; default SendMessage|Bash. */
  postToolUseMatcher?: string;
  /** CLAUDE.md files to skip. Default: the owner's global ~/.claude/CLAUDE.md, which
   *  otherwise loads as an ANCESTOR project file for any cwd under $HOME even with
   *  --setting-sources project,local (canary setting_sources, 2.1.303). */
  claudeMdExcludes?: string[];
  /** Permission mode `auto`: what its classifier is told about where the worker runs (`$defaults` is always kept). */
  autoMode?: { environment: string[] };
  extra?: Record<string, unknown>;
  /** The host answers PreToolUse itself (ClaudeProcessHandlers.preToolUse): no command hook for it. */
  preToolUseInHost?: boolean;
  /** A conversation with a finished worker (ENV.chatOnly): the hook is asked about every tool. The tools themselves stay on
   *  the command line as they were: taking one away changes the start of the request, and the prompt cache is lost. */
  chatOnly?: boolean;
}

type HookEntry = { matcher?: string; hooks: Array<{ type: 'command'; command: string; timeout?: number; onFailure?: 'block' }> };

/** Generated --settings (B.5): crossSessionInbound accept, no auto-memory, command hooks only. */
export function buildSettings(inp: SettingsInput): Record<string, unknown> {
  const cmd = (ev: string): string => `${inp.hookCommand} ${ev}`;
  const hooks: Record<string, HookEntry[]> = {};
  for (const ev of SPOOLED_HOOK_EVENTS) {
    const entry: HookEntry = { hooks: [{ type: 'command', command: cmd(ev), timeout: 10 }] };
    if (ev === 'PostToolUse') entry.matcher = inp.postToolUseMatcher ?? 'SendMessage|Bash';
    hooks[ev] = [entry];
  }
  // #115: the main-checkout write guard (packages/hooks/src/guard.ts) answers before the tool runs. A call it could not check
  // is refused: `--strict` for an error inside it, onFailure for a hook that crashed, did not start or ran out of time.
  if (!inp.preToolUseInHost) {
    hooks.PreToolUse = [{ matcher: inp.chatOnly ? '*' : PRE_TOOL_USE_MATCHER, hooks: [{ type: 'command', command: cmd('PreToolUse --strict'), timeout: 20, onFailure: 'block' }] }];
  }
  // Not in auto mode: a PermissionRequest hook that allows would run what the classifier blocked.
  if (!inp.autoMode && inp.permissionRequestCommands?.length) {
    hooks.PermissionRequest = [{ hooks: inp.permissionRequestCommands.map((c) => ({ type: 'command' as const, command: c, timeout: 15 })) }];
  }
  const out: Record<string, unknown> = {
    crossSessionInbound: 'accept',
    autoMemoryEnabled: false,
    // A model whose safeguards stop a request: the CLI goes on with it on the fallback model Claude Code has for that
    // kind of stop, instead of ending the turn. Its default today; written so that an update cannot turn it off quietly.
    switchModelsOnFlag: true,
    claudeMdExcludes: inp.claudeMdExcludes ?? [join(homedir(), '.claude', 'CLAUDE.md')],
    env: { DISABLE_AUTOUPDATER: '1' },
    hooks,
    ...(inp.autoMode ? { autoMode: { environment: ['$defaults', ...inp.autoMode.environment] } } : {}),
    ...inp.extra,
  };
  // Never http (or anything but command): a stuck hq added 30s to EVERY tool
  // call (bet 3). Checked on the final object so `extra` cannot sneak one in.
  for (const [ev, entries] of Object.entries((out.hooks ?? {}) as Record<string, HookEntry[]>)) {
    for (const e of entries) for (const h of e.hooks) {
      if ((h as { type: string }).type !== 'command') throw new Error(`hook ${ev}: only command hooks are allowed`);
    }
  }
  return out;
}

/**
 * The reviewer of a PR (company skills/reviewer): it can't edit, and it runs on the shift's configured model by name. A
 * subagent inherits the conversation's model, and that one may be lower since a safeguards' stop (hq model-switch.ts).
 */
export function reviewerAgent(model?: string): Record<string, unknown> {
  return { reviewer: {
    description: 'The independent reviewer of a PR, in a clean context and with no edit tools. Use it for every independent, narrow or owner review of a PR.',
    prompt: 'You are an independent reviewer: you did not write this code. Follow the review instructions you are given (the reviewer skill and the charter). '
      + 'You do not edit files: you check, run what the instructions allow, and report the findings and the decision.',
    disallowedTools: ['Edit', 'Write', 'NotebookEdit'],
    ...(model ? { model } : {}),
  } };
}

/** argv for one shift (B.5). */
export function buildArgs(spec: ShiftSpec): string[] {
  const a = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--replay-user-messages',
    spec.resume ? '--resume' : '--session-id', spec.sessionId,
    '--setting-sources', 'project,local',
    '--settings', spec.settingsFile,
    '--permission-mode', spec.permissionMode ?? 'bypassPermissions',
    '--disallowedTools', 'AskUserQuestion',
    '--strict-mcp-config',
    '--agents', JSON.stringify(reviewerAgent(spec.model)),
  ];
  if (spec.mcpConfigFile) a.push('--mcp-config', spec.mcpConfigFile);
  if (spec.appendSystemPromptFile) a.push('--append-system-prompt-file', spec.appendSystemPromptFile);
  if (spec.model) a.push('--model', spec.model);
  if (spec.effort) a.push('--effort', spec.effort);
  if (spec.extraArgs) a.push(...spec.extraArgs);
  return a;
}

/** bin/claude: first on a shift's PATH, it runs a `claude` from the shift's Bash on the shift's account (task 2470). */
export const SHIFT_CLAUDE_DIR = join(import.meta.dirname, '..', 'bin');

/**
 * Chromium asks systemd over the session bus for a scope of its own (`app-org.chromium.Chromium-<pid>.scope`) and leaves the
 * shift's cgroup: it outlives the shift, and its memory is not counted. It has no switch for that. It reads the bus address with
 * libdbus, which refuses a list with an entry that has no colon; systemd, podman and GLib skip that entry and use the next one.
 * So a worker's browser stays in the shift, and `company-run`, `systemctl --user` and podman work as before.
 */
export const NO_LIBDBUS = 'not-for-chromium;';

export function workerBusAddress(base: NodeJS.ProcessEnv): string | undefined {
  const bus = base.DBUS_SESSION_BUS_ADDRESS || (base.XDG_RUNTIME_DIR && `unix:path=${base.XDG_RUNTIME_DIR}/bus`);
  return !bus || bus.startsWith(NO_LIBDBUS) ? bus || undefined : NO_LIBDBUS + bus;
}

export function buildEnv(spec: ShiftSpec, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  // Never let a parent session's identity leak into a worker.
  for (const k of Object.keys(env)) {
    if (k.startsWith('CLAUDE_CODE_') || k === 'CLAUDECODE' || k === 'CLAUDE_CONFIG_DIR' || k === 'COMPANY_OAUTH_TOKEN_FILE' || k === 'COMPANY_ACCOUNT_LOGIN') delete env[k];
  }
  // The CLI drops CLAUDE_CODE_* from its Bash, so a `claude -p` there fell to ~/.claude, an empty login on hq-host and
  // ci-host (22/11). COMPANY_* reaches it: the path of the account's token, read by bin/claude, first on the PATH.
  env.PATH = [SHIFT_CLAUDE_DIR, ...(env.PATH ?? '').split(delimiter).filter((d) => d && d !== SHIFT_CLAUDE_DIR)].join(delimiter);
  const bus = workerBusAddress(base);
  Object.assign(env, {
    ...(bus ? { DBUS_SESSION_BUS_ADDRESS: bus } : {}),
    DISABLE_AUTOUPDATER: '1',
    // An account switch (B.7) resumes the same session on another account; from 2.1.341 on, `-p` stops there without this.
    CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
    // The CLI's own compaction: on a 1M-context model it would wait for ~1M, so a turn that never pauses (a task worker
    // between CI runs and reviews) grew to 625k (27/10). hq compacts a quiet shift at 250k with its own instructions
    // (rotation.ts); this catches the rest a little above it. spec.env can override it.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(AUTO_COMPACT_WINDOW),
    ...(spec.steps ? { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' } : {}),
    COMPANY_IDENTITY: spec.identity,
    COMPANY_SHIFT: spec.shift,
    COMPANY_SESSION_ID: spec.sessionId,
    COMPANY_STATE_DIR: spec.stateRoot,
  }, spec.env ?? {});
  if (spec.oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = spec.oauthToken;
  if (spec.oauthTokenFile) env.COMPANY_OAUTH_TOKEN_FILE = spec.oauthTokenFile;
  if (spec.configDir) env.CLAUDE_CONFIG_DIR = spec.configDir;
  // An account that never had a token: a `claude` in the shift's Bash runs on the login the shift itself runs on.
  if (!spec.oauthToken && !spec.oauthTokenFile) env.COMPANY_ACCOUNT_LOGIN = spec.configDir ?? 'default';
  return env;
}

/** --mcp-config content for the per-shift company server (+ optional others; `company` is always ours).
 *  null: the host answers `company` itself (ClaudeProcessHandlers.mcpServers). */
export function buildMcpConfig(companyCommand: string[] | null, others: Record<string, unknown> = {}): Record<string, unknown> {
  if (!companyCommand) return { mcpServers: others };
  const [command, ...args] = companyCommand;
  return { mcpServers: { ...others, company: { type: 'stdio', command, args } } };
}

/**
 * The browser the installer set up (scripts/install.sh, "the browser"): `<stateRoot>/browser/mcp.json` holds one
 * mcpServers entry for browser-memory. A shift adds it as `browser`, under the owner's own servers, so a `browser` in
 * ~/.claude.json (the first server's) still wins. No file: no installed browser, nothing to add.
 */
export function installedBrowserMcp(stateRoot: string, warn: (msg: string) => void = () => {}): Record<string, unknown> {
  const file = join(stateRoot, 'browser', 'mcp.json');
  if (!existsSync(file)) return {};
  try {
    const cfg = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) return { browser: cfg };
    warn(`${file}: not an object; the shift starts without the browser`);
  } catch (e) { warn(`${file}: ${(e as Error).message}; the shift starts without the browser`); }
  return {};
}

/**
 * The owner's user-scope MCP servers (`mcpServers` in ~/.claude.json, e.g. `browser`). Shifts run with
 * --strict-mcp-config and a managed CLAUDE_CONFIG_DIR, so the CLI never reads them by itself: without
 * this, no worker has a browser (principle 10). Read only, never written (dir-0016). Missing or broken
 * file: no extra servers, and the shift still starts with `company`.
 */
export function ownerMcpServers(
  claudeJson = join(homedir(), '.claude.json'), warn: (msg: string) => void = () => {},
): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(claudeJson, 'utf8')); } catch (e) {
    warn(`${claudeJson}: ${(e as Error).message}; the shift starts without the owner's MCP servers (no browser)`);
    return {};
  }
  const servers = (parsed as { mcpServers?: unknown } | null)?.mcpServers;
  if (servers === undefined) return {};
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    warn(`${claudeJson}: mcpServers is not an object; the shift starts without the owner's MCP servers`);
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [name, cfg] of Object.entries(servers)) {
    if (name !== 'company' && cfg && typeof cfg === 'object') out[name] = cfg;
  }
  return out;
}
