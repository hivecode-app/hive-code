// Live dictation: WS /api/dictate/live. The phone sends the audio as it records, hq passes it to the speech service
// of Claude itself and sends the words back while he speaks. An undocumented service on a subscription login, so:
//   - it is off unless hq.config.json names an account (`dictate.live.account`), and the toggle `dictation-live` turns it off at once;
//   - hq names itself as what it is. If the service starts asking for the marks of Claude Code or of the site, this way ends;
//   - one connection per dictation, never a retry. Whatever goes wrong closes the phone's socket, and the app sends its saved
//     recording through dictate-server (dictate.ts) as before;
//   - a refusal of a valid token (401, 403, or a close with 1008) turns the toggle off and tells the manager once: it is not knocked on again.
// The login is read by AccountManager.accessToken, and never reaches the phone, a log, an event or an error text.
//
// Phone → hq: binary frames of 16 kHz mono PCM16, then {"type":"end"}.
// hq → phone: first {"type":"no-fallback"} when this hq has no dictate-server to send the recording to, then {"type":"text","settled","interim"} (the whole text so far; `interim` may still change), then {"type":"done","text"}.
// Any close before `done` means: use the recording.
import { WebSocket, type RawData } from 'ws';
import { DICTATE_MAX_BYTES, transcribes } from './dictate.ts';
import type { Hq } from './hq.ts';
import { productPreferences } from './i18n.ts';

export const LIVE_PATH = '/api/dictate/live';
export const LIVE_TOGGLE = 'dictation-live';
const USER_AGENT = 'hive-code-dictation/1';

/** Where it goes and how long hq waits; the tests replace them. */
export const liveService = {
  url: 'wss://api.anthropic.com/api/ws/speech_to_text/voice_stream',
  connectMs: 5_000,
  /** No audio from the phone for this long: its link died. */
  silentMs: 20_000,
  /** From the end of the audio to the last word. */
  finishMs: 8_000,
  /** After the service said it failed: how long its connection stays open, to read the code it closes with. */
  codeMs: 1_500,
};

/** `language`: the owner's (org.yaml `owner_language`), added per dictation. */
const PARAMS = { encoding: 'linear16', sample_rate: '16000', channels: '1', endpointing_ms: '300', utterance_end_ms: '1000',
  stt_provider: 'deepgram-nova3', forward_interims: 'typed' };

const add = (a: string, b: string): string => [a, b].filter(Boolean).join(' ');
/** b opens with all of a, up to the end of a word: "לאחר" does not go on from "לא". */
const goesOn = (a: string, b: string): boolean => b.startsWith(a) && (!a || !/^[\p{L}\p{M}\p{N}]/u.test(b.slice(a.length)));

/**
 * The text so far. Within a stretch of speech an interim replaces the one before it, and a TranscriptText that goes on from the
 * last one replaces it; TranscriptEndpoint closes the stretch. Whether the service repeats closed stretches in the next one is
 * not documented: a stretch that opens with all that was closed (three words or more, so "כן, כן" stays two) is a repeat.
 */
export class Transcript {
  private closed = '';
  private said = '';
  private interim = '';

  get text(): string {
    return this.join(this.closed, this.said && !goesOn(this.said, this.interim) ? add(this.said, this.interim) : this.interim || this.said);
  }

  /** What will not change any more, and what still may. */
  get parts(): { settled: string; interim: string } {
    const whole = this.text, sure = this.join(this.closed, this.said);
    return goesOn(sure, whole) ? { settled: sure, interim: whole.slice(sure.length).trim() } : { settled: '', interim: whole };
  }

  /** false: nothing changed. */
  take(m: { type?: unknown; data?: unknown }): boolean {
    if (m.type === 'TranscriptEndpoint') {
      this.closed = this.text;
      this.said = this.interim = '';
      return true;
    }
    if (typeof m.data !== 'string') return false;
    const t = m.data.trim();
    if (m.type === 'TranscriptInterim') { this.interim = t; return true; }
    if (m.type !== 'TranscriptText') return false;
    if (!goesOn(this.said, t)) this.closed = this.join(this.closed, this.said);
    this.said = t;
    this.interim = '';
    return true;
  }

  private join(a: string, b: string): string { return a.split(/\s+/).length > 2 && goesOn(a, b) ? b : add(a, b); }
}

/** What runs one dictation on the phone's socket; null: this way is off, or there is no login to use now. */
export function liveDictation(hq: Hq): ((phone: WebSocket) => void) | null {
  const account = hq.cfg.dictate.live?.account;
  if (!account || !hq.store.toggle(LIVE_TOGGLE)) return null;
  const login = hq.accounts.accessToken(account);
  if (!login) return null;

  return (phone) => {
    const text = new Transcript();
    const waiting: Buffer[] = [];
    let bytes = 0, open = false, ended = false, over = false;
    let timer: NodeJS.Timeout | undefined;
    const up = new WebSocket(`${liveService.url}?${new URLSearchParams({ ...PARAMS, language: productPreferences(hq.cfg.companyDir).owner_language })}`, {
      headers: { authorization: `Bearer ${login.token}`, 'user-agent': USER_AGENT }, handshakeTimeout: liveService.connectMs, perMessageDeflate: false });

    /**
     * The one way out. `why`: a fixed word for the log, never a text of the service's. `code`: the service said it failed, and the
     * code it closes with says whether that is a refusal. The phone does not wait for it.
     */
    const finish = (why: string | null, code = false): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (code) timer = setTimeout(() => up.terminate(), liveService.codeMs);
      else up.terminate();
      if (why) console.error(`dictate-live: ${why}`);
      if (phone.readyState !== WebSocket.OPEN) return;
      if (!why) phone.send(JSON.stringify({ type: 'done', text: text.text }));
      phone.close(why ? 1011 : 1000);
    };
    const wait = (ms: number, why: string): void => { clearTimeout(timer); timer = setTimeout(() => finish(why), ms); };
    const end = (): void => { up.send(JSON.stringify({ type: 'CloseStream' })); wait(liveService.finishMs, 'no end of the text'); };

    if (!transcribes(hq.cfg.dictate)) phone.send(JSON.stringify({ type: 'no-fallback' }));
    wait(liveService.silentMs, 'no audio from the phone');
    phone.on('message', (data: RawData, binary: boolean) => {
      if (over || ended) return;
      if (!binary) {
        let type: unknown;
        try { type = (JSON.parse(String(data)) as { type?: unknown } | null)?.type; } catch { return; }
        if (type !== 'end') return;
        ended = true;
        if (open) end();
        return;
      }
      const chunk = data as Buffer;
      bytes += chunk.length;
      if (bytes > DICTATE_MAX_BYTES) return finish('recording too large');
      wait(liveService.silentMs, 'no audio from the phone');
      if (open) up.send(chunk);
      else waiting.push(chunk);
    });
    phone.on('close', () => finish(ended ? 'the phone left before the text' : null));

    up.on('open', () => {
      open = true;
      for (const c of waiting.splice(0)) up.send(c);
      if (ended) end();
    });
    up.on('message', (data: RawData) => {
      if (over) return;
      let m: { type?: unknown; data?: unknown; outcome?: unknown; complete?: unknown } | null;
      try { m = JSON.parse(String(data)) as typeof m; } catch { return; }
      if (!m) return;
      if (m.type === 'TranscriptStreamEnd') {
        const why = !ended ? 'the service ended the stream early' : m.outcome !== 'ok' || m.complete === false ? 'the text is not whole' : null;
        return finish(why, why !== null);
      }
      if (m.type === 'TranscriptError') return finish('the service reported an error', true);
      if (text.take(m)) phone.send(JSON.stringify({ type: 'text', ...text.parts }));
    });
    up.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      if (status === 401 || status === 403) refused(hq, account, login, status);
      finish(`refused with ${status}`);
    });
    up.on('error', () => finish('the connection to the service failed'));
    // 1008 (policy): let in, and then refused, also when an error came first and the phone is already gone.
    up.on('close', (code) => {
      clearTimeout(timer);
      if (code === 1008) refused(hq, account, login, code);
      finish('the service closed the connection');
    });
  };
}

/**
 * The service said no to a login that is valid: off until someone turns it on again, and the manager hears once.
 * A 401 or a 1008 for a token that is over, or that the CLI replaced meanwhile (it renews it minutes before its end), says nothing about the login.
 */
function refused(hq: Hq, account: string, used: { token: string; expiresAt: number }, status: number): void {
  if (status !== 403 && (used.expiresAt <= hq.store.now() || hq.accounts.accessToken(account)?.token !== used.token)) return;
  if (!hq.store.toggle(LIVE_TOGGLE)) return;
  hq.store.setToggle(LIVE_TOGGLE, false, true);
  hq.mailbox.tell({ from: 'hq', to: hq.cfg.managerId, kind: 'system', priority: 'next', body:
    `Live dictation is off now: Claude's speech service refused (${status}) the valid login of the account ${account}. `
    + `Dictation goes on through the recording, and nothing changed in the accounts. To turn it on again, once it is clear why it refused: the switch \`${LIVE_TOGGLE}\`.` });
}
