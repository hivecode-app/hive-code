// mcp-company / hooks -> hq ingest API (B.5 "nothing in a turn depends on hq").
// Owner: engine lane (client side). hq implements the server side.
//
// Transport: HTTP/1.1 over the unix socket <stateRoot>/hq.sock, or the URL in
// COMPANY_HQ_URL (http://host:port) when set. JSON bodies, UTF-8.
//
//   POST /v1/ops      body: WalEntry        -> 200 OpAck
//     Idempotent on WalEntry.id: hq must accept a replay of an id it already
//     stored and answer with the same ack. 4xx = permanent reject (the client
//     marks the entry failed and stops retrying); 5xx / network = retry.
//     A 4xx body is {ok:false, error, reason?}: `reason` is the Hebrew cause.
//     With `listening: true` the worker's tool call still waits, so a rejection
//     and OpAck.notes reach it in the tool result. Without it hq sends them as
//     messages (from `hq`, ref = entry id). A client whose caller stopped
//     waiting before the reply came sends the entry again without `listening`.
//   POST /v1/recall   body: RecallRequest   -> 200 RecallResponse
//     Read-only. The client gives up after 3s and falls back to grepping the
//     memory/ files of the company repo, marking the answer partial.

import type { IdentityId, ShiftId } from './index.ts';

export const COMPANY_API_VERSION = 1 as const;

export type OpName =
  | 'show' | 'tell' | 'ask' | 'remember' | 'handoff' | 'status'
  | 'open_team' | 'close_team' | 'suspend_team' | 'request_go' | 'open_ticket' | 'compose_home' | 'withdraw_ask' | 'withdraw_go';

export interface WalEntry {
  id: string;              // `${shift}:${ulid-ish}`, unique, idempotency key
  v: number;               // COMPANY_API_VERSION
  ts: string;              // ISO, when the worker called the tool
  identity: IdentityId;
  shift: ShiftId;
  sessionId: string | null;
  op: OpName;
  args: Record<string, unknown>;
  /** Of one attempt, never in the WAL: the tool call is still waiting for the reply. */
  listening?: boolean;
}

/** What the worker must hear about an op that was accepted. `id` is the message it becomes when no tool call waits for it. */
export interface OpNote { id: string; body: string; priority: 'now' | 'next'; ref?: string }

export interface OpAck {
  ok: true;
  id: string;
  notes?: OpNote[];
  /** Optional ids hq assigned, e.g. message id `m-8812` for tell/ask. */
  ref?: string;
  result?: unknown;
}

export interface RecallRequest {
  identity: IdentityId;
  shift: ShiftId;
  query: string;
  /** The same question in other phrasings (Hebrew and English); all are searched. `query` is the first of them. */
  queries?: string[];
  scope?: string;          // company | project:<p> | personal:<domain> | archive
  limit?: number;
}

export interface RecallItem {
  ref: string;             // e.g. dir-0142, memory/projects/lumo/x.md
  scope: string;
  title?: string;
  text: string;            // snippet
  score?: number;
  /** A memory registry read by its path: what `remember` with `mode: replace` sends back as `base_sha`. */
  base_sha?: string;
  /** Records this one replaced: they no longer come up in a search, and are read by their id. */
  replaces?: string[];
  /** Replaced records this one brought back, which are in force. */
  restores?: string[];
  /** Only on a replaced record read by its id: what replaced it, then what replaced that. The last one is in force. */
  replaced_by?: string[];
  /** The record's review date (YYYY-MM-DD) when it has passed: it may still be right, check before relying on it. */
  review_due?: string;
}

export interface RecallResponse {
  items: RecallItem[];
  partial?: boolean;
  /** What the answer does not cover, e.g. queries over the limit. */
  note?: string;
}

/** Prime file the shift-host/hq writes before (re)starting a shift; read by
 *  the SessionStart hook (`company hook SessionStart`). Path: shiftDir/prime.json */
export interface PrimeFile {
  v: 1;
  shift: ShiftId;
  identity: IdentityId;
  updatedAt: string;
  handoff?: string;        // L2, budget 4000
  steps?: string;          // the task's step list as the previous conversation left it, budget 600
  directives?: string;     // new directives since snapshot + L1 index, budget 400
  /** Body of the single most relevant L3 record (bet 9: injecting the top body
   *  lifted answers-from-injection from 2/20 to 13/20), budget 1800. */
  topRecord?: string;
  memoryIndex?: string;    // short L3 index, budget 1000
  inbox?: string;          // unhandled messages digest, budget 1000
  waiting?: string;        // the worker's own open questions and GO requests, budget 1000
  pointers?: string;       // "details: recall dir-0142", budget 200
  /** The owner's language, one line in it (ownerLanguageReminder), right under the header: after a compact the
   *  summary is English and this is the freshest line about it. Never cut. */
  language?: string;
}

/** Sums to 10,000; the header line is cut by the hard cap. A compact_summary
 *  handoff must be cut to its <summary> and 4K (bet 1: raw it reaches 8K). */
export const PRIME_BUDGETS = {
  handoff: 4000, steps: 600, directives: 400, topRecord: 1800, memoryIndex: 1000, inbox: 1000, waiting: 1000, pointers: 200,
} as const;
export const ADDITIONAL_CONTEXT_CAP = 10_000;

/** One hook invocation as appended to shiftDir/spool/<YYYYMMDDHH>.ndjson */
export interface SpoolLine {
  ts: string;
  event: string;           // hook_event_name
  pid: number;
  payload: unknown;        // the hook's stdin JSON (or {raw} if unparseable)
}

/** Spool event of a CronCreate or ScheduleWakeup the hook turned into a wake in hq (hooks wake.ts → hq wakes.ts). Payload: WakeHookPayload. */
export const WAKE_HOOK_EVENT = 'PreToolUse.wake';
export interface WakeHookPayload { at: number; reason: string; tool: string; tool_use_id: string | null; input: unknown }

/** Environment every shift child (hooks, mcp-company) receives. */
export const ENV = {
  identity: 'COMPANY_IDENTITY',
  shift: 'COMPANY_SHIFT',
  stateDir: 'COMPANY_STATE_DIR',   // root, default ~/.local/state/agent-company
  repo: 'COMPANY_REPO',            // the engine's main checkout (the hooks guard protects it; the memory/ fallback without COMPANY_HOME, empty since the split)
  home: 'COMPANY_HOME',            // the company: <home>/company and <home>/memory (company-home.ts)
  hqUrl: 'COMPANY_HQ_URL',
  sessionId: 'COMPANY_SESSION_ID',
  chatOnly: 'COMPANY_CHAT_ONLY',   // `1`: the task is closed and the owner is talking to its worker; the PreToolUse hook lets it only read and `tell`
} as const;
