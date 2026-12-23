// The words of an uploaded recording or video, through dictate-server. `POST /transcribe` there takes the app mic's
// form (dictation.dart): multipart, `audio` = a 16 kHz mono 16-bit WAV, `engine`. It names the file .wav to OpenAI
// whatever we send, so WAV it is. A minute per request, as the app does: inside every timeout and size limit on the
// way, and a failed piece costs a minute, not the whole recording.
import { open, rm, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { runMediaTool } from './media-process.ts';

const RATE = 16_000;
const SECOND = RATE * 2;
const PIECE_SECONDS = 60;
/** Transcription costs money per minute, so there is a ceiling (dir-0041). */
const MAX_SECONDS = 3600;
const PARALLEL = 4;
/** For sending all the pieces together: the message with this file waits for it (mailbox.ts). */
const TOTAL_MS = 90_000;

export interface Transcription { text: string; /** What is missing from `text`. */ error?: string }

export async function transcribeFile(path: string, dir: string, to: { url: string; token: string }, totalMs = TOTAL_MS): Promise<Transcription> {
  const pcm = join(dir, 'speech.pcm');
  try {
    // One second past the ceiling, to know that something was left out.
    await runMediaTool('ffmpeg', ['-nostdin', '-y', '-protocol_whitelist', 'file', '-i', path, '-vn', '-ac', '1', '-ar', String(RATE), '-t', String(MAX_SECONDS + 1), '-f', 's16le', pcm]);
    const bytes = (await stat(pcm)).size;
    const file = await open(pcm, 'r');
    try {
      const pieces = await split(file, Math.min(bytes, MAX_SECONDS * SECOND));
      const texts: (string | null)[] = pieces.map(() => null);
      const signal = AbortSignal.timeout(totalMs);
      const whys = new Set<string>(); // every reason once: an early 502 must not hide that the time ran out
      let next = 0;
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        for (let i = next++; i < pieces.length; i = next++) {
          try { texts[i] = await send(await read(file, ...pieces[i]!), to, signal); }
          catch (err) { whys.add(signal.aborted ? `לא הסתיים תוך ${totalMs / 1000} שניות` : (err as Error).message.slice(0, 200)); }
        }
      }));
      const why = [...whys].slice(-3).join(', ');
      const lost = texts.filter((t) => t === null).length;
      if (lost && lost === texts.length) throw new Error(why);
      const missing = [
        ...(lost ? [`${lost} מתוך ${texts.length} קטעים לא תומללו (${why})`] : []),
        ...(bytes > MAX_SECONDS * SECOND ? [`תומללו רק ${MAX_SECONDS / 60} הדקות הראשונות`] : []),
      ];
      const text = texts.map((t, i) => t ?? `[${clock(pieces[i]![0])} עד ${clock(pieces[i]![1])}: לא תומלל]`).filter(Boolean).join('\n');
      return { text, ...(missing.length ? { error: missing.join('; ') } : {}) };
    } finally { await file.close(); }
  } finally { await rm(pcm, { force: true }); }
}

/** [from, to) in bytes: at most a minute each, cut at the quietest 100 ms of its last 10 seconds, not inside a word. */
async function split(file: FileHandle, bytes: number): Promise<[number, number][]> {
  const pieces: [number, number][] = [], step = SECOND / 10;
  let from = 0;
  while (bytes - from > PIECE_SECONDS * SECOND) {
    const end = from + PIECE_SECONDS * SECOND, tail = await read(file, end - 10 * SECOND, end);
    let quietest = Infinity, cut = end;
    for (let at = 0; at + step <= tail.length; at += step) {
      let loud = 0;
      for (let n = at; n < at + step; n += 2) loud += Math.abs(tail.readInt16LE(n));
      if (loud <= quietest) { quietest = loud; cut = end - tail.length + at + step / 2; }
    }
    pieces.push([from, cut]); from = cut;
  }
  if (bytes > from) pieces.push([from, bytes]);
  return pieces;
}

async function read(file: FileHandle, from: number, to: number): Promise<Buffer> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(to - from), 0, to - from, from);
  return buffer.subarray(0, bytesRead);
}

async function send(pcm: Buffer, to: { url: string; token: string }, signal: AbortSignal): Promise<string> {
  const form = new FormData();
  form.set('engine', 'openai');
  form.set('audio', new Blob([wavHeader(pcm.length), new Uint8Array(pcm)], { type: 'audio/wav' }), 'audio.wav');
  const res = await fetch(new URL('/transcribe', to.url), { method: 'POST', headers: { authorization: `Bearer ${to.token}` }, body: form, signal });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`שירות התמלול ענה ${res.status}`); }
  const { text } = await res.json() as { text?: unknown };
  if (typeof text !== 'string') throw new Error('שירות התמלול ענה בלי טקסט');
  return text.trim();
}

function wavHeader(bytes: number): Uint8Array<ArrayBuffer> {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + bytes, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24); h.writeUInt32LE(SECOND, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(bytes, 40);
  return new Uint8Array(h);
}

const clock = (at: number): string => {
  const s = Math.floor(at / SECOND);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
