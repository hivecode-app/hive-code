// A contract file (org.yaml, a charter) parsed once per change of the file, not once per call (task 2287). /api/home,
// /api/tasks and /api/board each read org.yaml and every charter several times over, and parsing YAML was most of
// their time on the event loop: 0.8s for one /api/home with the cache warm. A stat per call keeps "read fresh": an
// edit or a deploy is seen on the next call, as before.
import { readFileSync, statSync } from 'node:fs';

const cache = new Map<string, { sig: string; parser: unknown; value: unknown }>();

/** The parsed file, frozen (callers share one value), or undefined when it does not exist. A parse error throws, as
 *  readFileSync + parse did, and is not kept: the next call tries again. */
export function parsedFile<T>(file: string, parse: (text: string) => T): T | undefined {
  let sig: string;
  try {
    const s = statSync(file);
    sig = `${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch {
    cache.delete(file);
    return undefined;
  }
  const hit = cache.get(file);
  if (hit && hit.sig === sig && hit.parser === parse) return hit.value as T;
  const value = deepFreeze(parse(readFileSync(file, 'utf8')));
  cache.set(file, { sig, parser: parse, value });
  return value;
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}
