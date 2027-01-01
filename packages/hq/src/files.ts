import { artifactInfo } from './artifacts.ts';
import type { Store } from './store.ts';
import { type Uploads, toDTO } from './uploads.ts';

export type FileKind = 'images' | 'documents' | 'audio' | 'apps' | 'other';
export function fileKind(mime: string): FileKind {
  if (/^(image|video)\//.test(mime)) return 'images';
  if (mime.startsWith('audio/')) return 'audio';
  if (/pdf|officedocument|opendocument|text\//.test(mime)) return 'documents';
  return 'other';
}

const CHAT = `CASE WHEN m.from_identity = 'owner' THEN m.to_identity ELSE m.from_identity END`;
const PAGE = 200;

/** Longest stretch without letting the rest of hq go on. */
const SLICE_MS = 25;

/** Only owner conversations. Task membership is the shift active when the message was written. The list comes from messages_files
 *  alone; captions, tasks and apps are read only for the page that is shown. From a cold disk even that is half a second and
 *  more of small reads, so whatever else waits for hq goes in between. */
export async function listFiles(store: Store, uploads: Uploads, filters: { chat?: string; task?: number; kind?: string; offset?: number } = {}) {
  const { chat, task, kind } = filters;
  let since = performance.now();
  const breathe = async () => {
    if (performance.now() - since < SLICE_MS) return;
    await new Promise((r) => setImmediate(r));
    since = performance.now();
  };
  const taskOf = store.db.prepare(`SELECT task_id FROM shifts WHERE identity = ? AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)
    ORDER BY started_at DESC LIMIT 1`).pluck();
  const taskAt = (who: string, at: number) => (taskOf.get(who, at, at) as number | null | undefined) ?? null;
  // Only who ever had a shift on the task can have a file of it.
  const workers = task == null ? null : new Set(store.db.prepare('SELECT DISTINCT identity FROM shifts WHERE task_id = ?').pluck().all(task) as string[]);
  await breathe();

  const found: { message: string; created_at: number; chat: string; file?: { upload: string; sender: string }; app?: { id: string; task: number | null; kind: FileKind } }[] = [];
  if (kind !== 'apps') {
    const rows = store.db.prepare(`SELECT m.id AS message, m.from_identity AS sender, m.created_at, json_extract(a.value, '$.id') AS upload, ${CHAT} AS chat
      FROM messages m INDEXED BY messages_files, json_each(m.attachments) a
      WHERE m.attachments IS NOT NULL AND (m.from_identity = 'owner' OR m.to_identity = 'owner')
        ${chat ? `AND ${CHAT} = @chat` : ''}
      ORDER BY m.created_at DESC, m.id DESC, a.key`).all(chat ? { chat } : {}) as { message: string; sender: string; created_at: number; upload: string; chat: string }[];
    const mimeOf = store.db.prepare('SELECT mime FROM uploads WHERE id = ?').pluck();
    for (const r of rows) {
      await breathe();
      const mime = mimeOf.get(r.upload) as string | undefined;
      if (mime === undefined || kind && fileKind(mime) !== kind) continue;
      if (workers && !(workers.has(r.chat) && taskAt(r.chat, r.created_at) === task)) continue;
      found.push({ message: r.message, created_at: r.created_at, chat: r.chat, file: { upload: r.upload, sender: r.sender } });
    }
  }
  if (!kind || kind === 'apps' || kind === 'documents') {
    const artifacts = store.db.prepare('SELECT id, owner, task_id, message_id, kind FROM artifacts').all() as { id: string; owner: string; task_id: number | null; message_id: string; kind: string }[];
    const sentAt = store.db.prepare('SELECT created_at FROM messages WHERE id = ?').pluck();
    for (const a of artifacts) {
      if (chat && a.owner !== chat || task != null && a.task_id !== task) continue;
      const shown: FileKind = a.kind === 'doc' ? 'documents' : 'apps';
      if (kind && kind !== shown) continue;
      await breathe();
      const created_at = sentAt.get(a.message_id) as number | undefined;
      if (created_at !== undefined) found.push({ message: a.message_id, created_at, chat: a.owner, app: { id: a.id, task: a.task_id, kind: shown } });
    }
  }
  found.sort((a, b) => b.created_at - a.created_at || b.message.localeCompare(a.message));

  const offset = filters.offset ?? 0;
  const caption = store.db.prepare('SELECT substr(body, 1, 240) FROM messages WHERE id = ?').pluck();
  const files = [];
  for (const { message, created_at, chat, file, app } of found.slice(offset, offset + PAGE)) {
    await breathe();
    if (app) {
      const info = artifactInfo(store, app.id);
      if (info) files.push({ id: app.id, name: info.title, mime: 'application/x-company-artifact', bytes: 0, message, sender: chat, created_at, chat, task: app.task, kind: app.kind, artifact: info });
      continue;
    }
    const upload = uploads.get(file!.upload);
    if (upload) files.push({ ...toDTO(upload), message, sender: file!.sender, caption: caption.get(message) as string, created_at, chat, task: taskAt(chat, created_at), kind: fileKind(upload.mime) });
  }
  return { files, total: found.length, next: found.length > offset + PAGE ? offset + PAGE : null };
}
