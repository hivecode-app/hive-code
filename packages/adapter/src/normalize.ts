// stream-json (CLI stdout) -> EngineEvent. The only place that knows the wire shapes.
// Unknown shapes become `other` (never dropped, never fatal).
import type { EngineEvent, StepsChange, StepState } from '@company/shared';

type J = Record<string, any>;

export interface LifecycleSignal {
  commandUuid: string;
  state: string;           // queued | started | completed | cancelled | ...
}

export interface ControlResponse {
  requestId: string;
  ok: boolean;
  response?: unknown;
  error?: string;
}

export interface Normalized {
  events: EngineEvent[];
  lifecycle?: LifecycleSignal;
  control?: ControlResponse;
  /** CLI -> host control_request (e.g. can_use_tool); host must answer. */
  inboundControl?: { requestId: string; subtype: string; request: J };
}

const preview = (v: unknown, n = 400): string => {
  const s = typeof v === 'string' ? v
    : Array.isArray(v) ? v.map((b: J) => (typeof b?.text === 'string' ? b.text : '')).join('')
      : JSON.stringify(v ?? '');
  return s.length > n ? s.slice(0, n) + '…' : s;
};

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter((b: J) => b?.type === 'text').map((b: J) => b.text).join('') : '';

/**
 * Per-process stream state. Deltas carry no message id on the wire; the id arrives once in `message_start`.
 * Stamping it on every delta lets a client grow the bubble that the final `text` (same messageId) replaces,
 * instead of a second bubble (chat.md §2.3א: one reply, one bubble).
 * model: the main conversation's, from `init`, or the one it fell to since.
 */
export interface StreamState { messageId?: string; model?: string; stepCalls?: Map<string, StepCall> }

/** A TaskCreate or TaskUpdate that has no result yet. `sub`: a subagent's, which shares the CLI's list with the worker. */
interface StepCall { name: string; input: J; sub: boolean }
const STEP_STATE: Record<string, StepState> = { pending: 'pending', in_progress: 'active', completed: 'done' };
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/** Claude Code's task list, one call at a time and only once it succeeded: a new step has its id in the result's text. A step
 *  that a subagent adds is not the worker's; a change it makes to one of the worker's is, as the worker sees it too. */
function stepChange(call: StepCall, text: string): StepsChange | null {
  const { input } = call, active = str(input.activeForm), title = str(input.subject);
  if (call.name === 'TaskCreate') {
    const id = /^Task #(\S+) created/.exec(text)?.[1];
    return id && title && !call.sub ? { op: 'add', id, title, ...(active ? { active } : {}) } : null;
  }
  const id = String(input.taskId ?? '').replace(/^#/, '');
  if (!id || !text.startsWith('Updated task')) return null;
  if (input.status === 'deleted') return { op: 'drop', id };
  const state = STEP_STATE[input.status];
  return state || title || active ? { op: 'change', id, ...(title ? { title } : {}), ...(active ? { active } : {}), ...(state ? { state } : {}) } : null;
}

export function normalize(o: J, st: StreamState = {}): Normalized {
  const type = o?.type;
  const ev: EngineEvent[] = [];
  switch (type) {
    case 'system': {
      const sub = o.subtype;
      if (sub === 'init') {
        st.model = o.model;
        ev.push({ kind: 'init', sessionId: o.session_id, model: o.model, cwd: o.cwd, tools: o.tools ?? [],
          permissionMode: o.permissionMode, messagingSocketPath: o.messaging_socket_path,
          memoryPaths: o.memory_paths, version: o.claude_code_version });
      } else if (sub === 'compact_boundary') {
        const m = o.compact_metadata ?? o.compactMetadata ?? {};
        ev.push({ kind: 'compact', trigger: m.trigger, preTokens: m.pre_tokens ?? m.preTokens,
          postTokens: m.post_tokens ?? m.postTokens });
      } else if (sub === 'status') {
        ev.push({ kind: 'status', status: o.status ?? null });
      } else if (sub === 'hook_started' || sub === 'hook_response') {
        ev.push({ kind: 'hook', phase: sub === 'hook_started' ? 'started' : 'response',
          event: o.hook_event ?? o.hook_event_name ?? '', name: o.hook_name, outcome: o.outcome });
      } else if (sub === 'peer_message_hold') {
        ev.push({ kind: 'peer_hold', state: o.state, cause: o.cause, lane: o.lane });
      } else {
        // Safeguards stopped the turn and it goes on on another model: the conversation's from here, unless only a subagent's.
        if (sub === 'model_refusal_fallback' && o.scope !== 'local' && typeof o.fallback_model === 'string') st.model = o.fallback_model;
        ev.push({ kind: 'other', type, subtype: sub, raw: o });
      }
      return { events: ev };
    }
    case 'stream_event': {
      const e = o.event ?? {};
      // Subagent streams interleave with the main one; only the main conversation's id is tracked.
      if (e.type === 'message_start' && !o.parent_tool_use_id) st.messageId = e.message?.id ?? undefined;
      if (e.type === 'content_block_delta') {
        const d = e.delta ?? {};
        const mid = o.parent_tool_use_id ? {} : st.messageId ? { messageId: st.messageId } : {};
        if (d.type === 'text_delta' && typeof d.text === 'string') {
          return { events: [{ kind: 'text_delta', text: d.text, ...mid }] };
        }
        if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
          return { events: [{ kind: 'thinking_delta', text: d.thinking, ...mid }] };
        }
      }
      return { events: [] };   // message_stop etc. carry nothing we need
    }
    case 'assistant': {
      const m = o.message ?? {};
      for (const b of (Array.isArray(m.content) ? m.content : []) as J[]) {
        if (b.type === 'text') {
          ev.push({ kind: 'text', text: b.text, messageId: m.id, ...(o.parent_tool_use_id ? { parentToolUseId: o.parent_tool_use_id } : {}) });
        }
        else if (b.type === 'tool_use') {
          ev.push({ kind: 'tool_use', toolUseId: b.id, name: b.name, input: b.input,
            parentToolUseId: o.parent_tool_use_id ?? undefined });
          if (b.name === 'TaskCreate' || b.name === 'TaskUpdate') (st.stepCalls ??= new Map()).set(b.id, { name: b.name, input: b.input ?? {}, sub: !!o.parent_tool_use_id });
        }
      }
      return { events: ev };
    }
    case 'user': {
      const m = o.message ?? {};
      if (o.isReplay === true) {
        return { events: [{ kind: 'user_echo', uuid: o.uuid, text: textOf(m.content) }] };
      }
      for (const b of (Array.isArray(m.content) ? m.content : []) as J[]) {
        if (b.type === 'tool_result') {
          ev.push({ kind: 'tool_result', toolUseId: b.tool_use_id, isError: b.is_error === true, preview: preview(b.content) });
          const call = st.stepCalls?.get(b.tool_use_id);
          st.stepCalls?.delete(b.tool_use_id);
          const change = call && b.is_error !== true ? stepChange(call, preview(b.content)) : null;
          if (change) ev.push({ kind: 'steps', change });
        }
      }
      if (!ev.length) ev.push({ kind: 'other', type, raw: o });
      return { events: ev };
    }
    case 'result': {
      const mu = o.modelUsage ?? {};
      // modelUsage holds every model the session ever used, a resumed one's old model first, and its subagents' (task 3691).
      const cw = (st.model ? [mu[st.model]] : Object.values(mu)).map((x: any) => x?.contextWindow).find((x) => typeof x === 'number');
      ev.push({ kind: 'result', subtype: o.subtype, isError: o.is_error === true, text: o.result,
        numTurns: o.num_turns, costUsd: o.total_cost_usd, durationMs: o.duration_ms, usage: o.usage,
        ...(st.model ? { model: st.model } : {}), contextWindow: cw as number | undefined, permissionDenials: o.permission_denials });
      return { events: ev };
    }
    case 'rate_limit_event': {
      const r = o.rate_limit_info ?? {};
      const w = r.unifiedWindows ?? {};
      ev.push({ kind: 'rate_limit', status: r.status, rateLimitType: r.rateLimitType, resetsAt: r.resetsAt,
        fiveHour: w.five_hour?.utilization, sevenDay: w.seven_day?.utilization });
      return { events: ev };
    }
    case 'command_lifecycle':
      return { events: [], lifecycle: { commandUuid: o.command_uuid, state: o.state } };
    case 'control_response': {
      const r = o.response ?? {};
      return { events: [], control: { requestId: r.request_id, ok: r.subtype === 'success',
        response: r.response, error: r.error } };
    }
    case 'control_request':
      return { events: [], inboundControl: { requestId: o.request_id, subtype: o.request?.subtype, request: o.request ?? {} } };
    default:
      return { events: [{ kind: 'other', type: String(type), subtype: o?.subtype, raw: o }] };
  }
}
