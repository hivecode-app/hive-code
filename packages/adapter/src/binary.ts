// Pinned Claude Code binary (B.5 "binary", B.6 "pinned version").
// Layout: ~/.local/share/agent-company/claude/<ver>/claude   (private prefix)
//         ~/.local/share/agent-company/claude/current -> <ver>
// The owner's global install (~/.npm-global) is never used or modified.
import { existsSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

export const PINNED_VERSION = '2.1.358';

export function claudeRoot(home = homedir()): string {
  return join(home, '.local/share/agent-company/claude');
}

export function resolveClaudeBin(opts: { env?: NodeJS.ProcessEnv; home?: string } = {}): string {
  const env = opts.env ?? process.env;
  if (env.COMPANY_CLAUDE_BIN) return env.COMPANY_CLAUDE_BIN;
  const root = claudeRoot(opts.home);
  for (const p of [join(root, 'current', 'claude'), join(root, PINNED_VERSION, 'claude')]) {
    if (existsSync(p)) return p;
  }
  throw new Error(`pinned claude not found under ${root}; run scripts/install-claude.sh ${PINNED_VERSION}`);
}

/** The Codex version the adapter is written against (adapter/contract.yaml `codex`). Installed only where Codex is wanted. */
export const CODEX_PINNED_VERSION = '0.180.0';

/**
 * The Codex that runs workers: ~/.local/share/agent-company/codex/current/codex, next to Claude's. `current` moves only
 * after scripts/canary-codex.mjs passed (scripts/install-codex.sh), so there is no fallback to another version or to
 * `codex` on PATH. Not installed: starting it fails with ENOENT.
 */
export function codexBin(home = homedir()): string {
  return join(home, '.local/share/agent-company/codex/current/codex');
}

export function binaryVersion(bin: string): string | null {
  try {
    const out = execFileSync(bin, ['--version'], {
      encoding: 'utf8', timeout: 15_000, env: { ...process.env, DISABLE_AUTOUPDATER: '1' },
    });
    return /(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null;
  } catch { return null; }
}

export function currentPinned(home = homedir()): string | null {
  try { return readlinkSync(join(claudeRoot(home), 'current')); } catch { return null; }
}

export function realBin(bin: string): string {
  try { return realpathSync(bin); } catch { return bin; }
}
