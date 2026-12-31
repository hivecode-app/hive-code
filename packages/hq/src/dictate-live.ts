// Live dictation: WS /api/dictate/live. The phone sends the audio as it records, hq passes it to the speech service
// of Claude itself and sends the words back while he speaks. An undocumented service on a subscription login, so:
//   - it is off unless hq.config.json names an account (`dictate.live.account`), and the toggle `dictation-live` turns it off at once;
//   - hq names itself as what it is. If the service starts asking for the marks of Claude Code or of the site, this way ends;
//   - one connection to the service per connection of the phone, and hq never opens another by itself. Whatever goes wrong closes
//     the phone's socket. The app then connects again a few times at most and sends the sound from its start, as fast as the link
//     goes (live_dictation.dart): the service took 11 minutes of audio at once and answered in 11 s (12/2026). It waits longer
//     than `codeMs` first, so a refusal is known here before it asks. "Try again" on a kept recording is one connection per tap;
//   - a refusal of a valid token (401, 403, or a close with 1008) turns the toggle off and tells the manager once: it is not knocked on again.
// The login is read by AccountManager.accessToken, and never reaches the phone, a log, an event or an error text.
//
// Phone → hq: binary frames of 16 kHz mono PCM16, then {"type":"end"}.
// hq → phone: first {"type":"no-fallback"} when this hq has no dictate-server to send the recording to, then {"type":"text","settled","interim"} (the whole text so far; `interim` may still change), then {"type":"done","text"} (no text: no speech was heard).
// {"type":"received"} comes every RECEIVED_EVERY of audio, so a phone that sends a saved recording knows the link is alive.
// {"type":"ready"}: the service opened only after the end of the audio, and its time to finish starts now.
// {"type":"failed","why"} (`refused`, `timeout` or `service`) comes before the close when the service brings no text, so the phone says so at once.
// Any close before `done` means: this connection brings no more. The app connects again, or uses the recording.
import { WebSocket, type RawData } from 'ws';
import { DICTATE_MAX_BYTES, transcribes } from './dictate.ts';
import type { Hq } from './hq.ts';
import { productPreferences } from './i18n.ts';

export const LIVE_PATH = '/api/dictate/live';
export const LIVE_TOGGLE = 'dictation-live';
const USER_AGENT = 'hive-code-dictation/1';
const BYTES_PER_SECOND = 32_000;
/** The app counts the sound by it (live_dictation.dart `_receivedEvery`). */
const RECEIVED_EVERY = 64 * 1024;

/** Where it goes and how long hq waits; the tests replace them. */
export const liveService = {
  url: 'wss://api.anthropic.com/api/ws/speech_to_text/voice_stream',
  connectMs: 5_000,
  /** No audio from the phone for this long: its link died. */
  silentMs: 20_000,
  /** From the end of the audio, or from the last words after it, to the next ones. More for each minute that arrived faster than
   *  it was spoken (a saved recording, or the sound again after a dropped connection). The app waits longer (live_dictation.dart `patience`). */
  finishMs: 8_000,
  finishMsPerMinute: 2_000,
  /** After the service said it failed: how long its connection stays open, to read the code it closes with. */
  codeMs: 1_500,
};

const NO_END = 'no end of the text';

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

/** The account the live dictation goes on; null: it is off. */
export const liveAccount = (hq: Hq): string | null => (hq.store.toggle(LIVE_TOGGLE) && hq.cfg.dictate.live?.account) || null;

/** What runs one dictation on the phone's socket; null: this way is off, or there is no login to use now. */
export function liveDictation(hq: Hq): ((phone: WebSocket) => void) | null {
  const account = liveAccount(hq);
  if (!account) return null;
  const login = hq.accounts.accessToken(account);
  if (!login) return null;

  return (phone) => {
    const text = new Transcript();
    const waiting: Buffer[] = [];
    let bytes = 0, open = false, ended = 0, over = false, wordsAt = 0, answers = false;
    let timer: NodeJS.Timeout | undefined;
    const started = performance.now();
    const up = new WebSocket(`${liveService.url}?${new URLSearchParams({ ...PARAMS, language: productPreferences(hq.cfg.companyDir).owner_language })}`, {
      headers: { authorization: `Bearer ${login.token}`, 'user-agent': USER_AGENT }, handshakeTimeout: liveService.connectMs, perMessageDeflate: false });

    /**
     * The one way out. `why`: for the log, never a text of the service's. `code`: the service said something else than
     * a whole text, and the code it closes with says whether that is a refusal. The phone does not wait for it.
     * `tell`: what the phone hears about it.
     */
    const finish = (why: string | null, code = false, tell: 'refused' | 'timeout' | 'service' = 'service'): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (code) timer = setTimeout(() => up.terminate(), liveService.codeMs);
      else up.terminate();
      const seconds = (n: number): string => `${n.toFixed(1)} s`;
      const quiet = why === NO_END ? `, last words at ${seconds(wordsAt / BYTES_PER_SECOND)}, its connection ${answers ? 'answers' : 'does not answer'}` : '';
      if (why || bytes) console.error(`dictate-live: ${why ?? (!ended ? 'the phone left while recording' : text.text ? 'done' : 'no speech')} `
        + `(${seconds(bytes / BYTES_PER_SECOND)} of audio${ended ? `, ${seconds((performance.now() - ended) / 1000)} after its end` : ''}${quiet})`);
      if (phone.readyState !== WebSocket.OPEN) return;
      phone.send(JSON.stringify(why ? { type: 'failed', why: tell } : { type: 'done', text: text.text }));
      phone.close(why ? 1011 : 1000);
    };
    const wait = (ms: number, why: string): void => { clearTimeout(timer); timer = setTimeout(() => finish(why, false, 'timeout'), ms); };
    const waitForText = (): void => {
      const ahead = Math.max(0, bytes / BYTES_PER_SECOND - (ended - started) / 1000);
      wait(liveService.finishMs + ahead / 60 * liveService.finishMsPerMinute, NO_END);
    };
    const end = (): void => { up.ping(); up.send(JSON.stringify({ type: 'CloseStream' })); waitForText(); };

    if (!transcribes(hq.cfg.dictate)) phone.send(JSON.stringify({ type: 'no-fallback' }));
    wait(liveService.silentMs, 'no audio from the phone');
    phone.on('message', (data: RawData, binary: boolean) => {
      if (over || ended) return;
      if (!binary) {
        let type: unknown;
        try { type = (JSON.parse(String(data)) as { type?: unknown } | null)?.type; } catch { return; }
        if (type !== 'end') return;
        ended = performance.now();
        if (open) end();
        return;
      }
      const chunk = data as Buffer;
      const before = bytes;
      bytes += chunk.length;
      if (bytes > DICTATE_MAX_BYTES) return finish('recording too large');
      if (Math.floor(bytes / RECEIVED_EVERY) > Math.floor(before / RECEIVED_EVERY)) phone.send(JSON.stringify({ type: 'received' }));
      wait(liveService.silentMs, 'no audio from the phone');
      if (open) up.send(chunk);
      else waiting.push(chunk);
    });
    phone.on('close', () => finish(ended ? 'the phone left before the text' : null));

    up.on('open', () => {
      open = true;
      for (const c of waiting.splice(0)) up.send(c);
      if (!ended) return;
      if (phone.readyState === WebSocket.OPEN) phone.send(JSON.stringify({ type: 'ready' }));
      end();
    });
    up.on('message', (data: RawData) => {
      if (over) return;
      let m: { type?: unknown; data?: unknown; outcome?: unknown; complete?: unknown } | null;
      try { m = JSON.parse(String(data)) as typeof m; } catch { return; }
      if (!m) return;
      if (m.type === 'TranscriptStreamEnd') {
        // `empty`: it listened to the end and heard no speech (silence, a short press). Not a fault, unless words came before it.
        const whole = m.complete !== false && (m.outcome === 'ok' || (m.outcome === 'empty' && !text.text));
        const outcome = typeof m.outcome === 'string' && /^[a-z_-]{1,32}$/i.test(m.outcome) ? m.outcome : 'unknown';
        const why = ended && whole ? null : `${ended ? 'the text is not whole' : 'the service ended the stream early'}: `
          + `outcome ${outcome}, complete ${typeof m.complete === 'boolean' ? m.complete : 'unknown'}`;
        return finish(why, why !== null || m.outcome !== 'ok');
      }
      if (m.type === 'TranscriptError') return finish('the service reported an error', true);
      const before = text.text;
      if (!text.take(m)) return;
      wordsAt = bytes;
      phone.send(JSON.stringify({ type: 'text', ...text.parts }));
      if (ended && text.text !== before) waitForText();
    });
    up.on('pong', () => { answers = true; });
    up.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      const no = status === 401 || status === 403;
      if (no) refused(hq, account, login, status);
      finish(`refused with ${status}`, false, no ? 'refused' : 'service');
    });
    up.on('error', () => finish('the connection to the service failed'));
    // 1008 (policy): let in, and then refused, also when an error came first and the phone is already gone.
    up.on('close', (code) => {
      clearTimeout(timer);
      if (code === 1008) refused(hq, account, login, code);
      if (over && ![1000, 1005, 1006].includes(code)) console.error(`dictate-live: the service then closed with ${code}`);
      finish(`the service closed the connection with ${code}`, false, code === 1008 ? 'refused' : 'service');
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
