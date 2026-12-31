import { existsSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';

/** What a document's Markdown says about itself. The app splits it the same way (ui/media/doc_parse.dart). */
export interface DocSection { title: string; options: string[] }
export interface DocImage { src: string }

export const DOC_IMAGE = /\.(?:png|jpe?g|webp|gif)$/i;
const FENCE = /^\s*```/, HEADING = /^(#{1,4})\s+(\S.*)$/, CHOICE = /^\[choice:(.+)\]$/, IMAGE = /^!\[([^\]]*)\]\(([^)\s]+)\)$/;

/** The lines outside code blocks, without the spaces at their end. A line can be as long as the document, so no pattern here may take more than linear time. */
function* prose(text: string): Generator<string> {
  let code = false;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (FENCE.test(line)) { code = !code; continue; }
    if (!code) yield line.trimEnd();
  }
}

/** Every heading, except the document's own title. A title that comes twice is told apart by its number. */
export function docSections(text: string): DocSection[] {
  const sections: DocSection[] = [], seen = new Map<string, number>(), names = new Set<string>();
  let first = true;
  for (const line of prose(text)) {
    const heading = HEADING.exec(line), choice = CHOICE.exec(line);
    if (heading && !(first && heading[1] === '#')) {
      const own = heading[2]!;
      let n = seen.get(own) ?? 0, title: string;
      do title = ++n === 1 ? own : `${own} (${n})`; while (names.has(title));
      seen.set(own, n); names.add(title);
      sections.push({ title, options: [] });
    }
    if (line.trim()) first = false;
    const section = sections.at(-1);
    if (choice && section && !section.options.length) section.options = choiceOptions(choice[1]!);
  }
  return sections;
}

const choiceOptions = (raw: string): string[] => {
  const options = [...new Set(raw.split('|').map((o) => o.trim()).filter(Boolean))];
  return options.length >= 2 && options.length <= 4 ? options : [];
};

/** Minutes to read, at a pace that fits Hebrew and English alike. */
export const docMinutes = (text: string): number =>
  Math.max(1, Math.round((text.replace(/\]\([^)\n]{0,500}\)/g, ']').match(/[\p{L}\p{N}]+/gu)?.length ?? 0) / 200));

/** What the worker should fix: each of these shows as text, as a link or not at all. */
export function docWarnings(text: string, dir: string): string[] {
  const warnings = new Set<string>();
  let titled = false, chose = false;
  for (const line of prose(text)) {
    if (HEADING.test(line)) { titled = true; chose = false; }
    const image = IMAGE.exec(line)?.[2];
    if (image) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(image)) warnings.add(`image is not loaded from the network, it shows as a link: ${image}`);
      else if (!DOC_IMAGE.test(image)) warnings.add(`image must be PNG, JPEG, WebP or GIF: ${image}`);
      else if (!docFile(dir, image)) warnings.add(`image not found next to index.md: ${image}`);
    } else if (/!\[[^\]]{0,300}\]\([^)]{0,300}\)/.test(line)) warnings.add('an image shows only on a line of its own');
    const choice = CHOICE.exec(line);
    if (choice && !choiceOptions(choice[1]!).length) warnings.add(`a choice needs 2 to 4 different options: ${line}`);
    else if (choice && !titled) warnings.add('a choice belongs under a heading');
    else if (choice && chose) warnings.add(`a section has one choice, this one shows as text: ${line}`);
    else if (choice) chose = true;
    if (/<\/?(?:a|b|br|details|div|h[1-6]|i|img|p|script|span|style|summary|table|td|th|tr|ul|ol|li)\b[^>]{0,300}>/i.test(line.replace(/`[^`]*`/g, ''))) warnings.add('HTML shows as plain text in a document');
  }
  return [...warnings];
}

/** An image of the document, inside its own directory. */
export function docFile(dir: string, src: string): string | null {
  let name: string;
  try { name = decodeURIComponent(src); } catch { return null; }
  const path = resolve(dir, name);
  return DOC_IMAGE.test(path) && path.startsWith(dir + sep) && existsSync(path) && statSync(path).isFile() ? path : null;
}
