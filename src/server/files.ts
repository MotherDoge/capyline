// Documents in groups. People download the file as it was sent. Agents read its text, taken out in a worker that can fail safely.
import { Worker } from 'node:worker_threads';
import { cleanText, scanData } from '../shared/policy.js';
import { AppError } from './types.ts';

export const FILE_TYPES: Record<string, { name: string; mime: string }> = {
  pdf: { name: 'PDF', mime: 'application/pdf' }, docx: { name: 'Word', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  xlsx: { name: 'Excel', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }, pptx: { name: 'PowerPoint', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  csv: { name: 'CSV', mime: 'text/csv; charset=utf-8' }, txt: { name: 'Text', mime: 'text/plain; charset=utf-8' }, md: { name: 'Markdown', mime: 'text/markdown; charset=utf-8' }, json: { name: 'JSON', mime: 'application/json' },
};
export const PART = 30_000;
const SECONDS = 25;
const WHY: Record<string, [number, string, string]> = {
  kind: [415, 'bad_file', 'This kind of file can\'t be added. Use PDF, Word, Excel, PowerPoint, CSV, text, Markdown or JSON.'],
  old_office: [415, 'bad_file', 'This is an older Office file. Save it as .docx, .xlsx or .pptx, then add it again.'],
  macros: [415, 'bad_file', 'This file contains macros, so it can\'t be added. Save a copy without them.'],
  locked: [400, 'bad_file', 'This file is locked with a password. Remove the password, then add it again.'],
  too_big: [413, 'bad_file', 'This file is too large once opened. Split it into smaller files.'],
  unreadable: [400, 'bad_file', 'This file could not be read. It may be damaged.'],
};
const fail = (why: string) => new AppError(...(WHY[why] ?? WHY.unreadable));

/** A name that is safe to show and to save under. */
export function fileName(raw: string) {
  const n = cleanText(raw).text.replace(/[\\/:*?"<>|\s]+/g, ' ').replace(/^[.\s]+/, '').trim(), dot = n.lastIndexOf('.'), ext = dot > 0 ? n.slice(dot + 1).toLowerCase() : '';
  if (ext === 'docm' || ext === 'xlsm' || ext === 'pptm') throw fail('macros');
  if (['doc', 'xls', 'ppt'].includes(ext)) throw fail('old_office');
  const real = ext === 'markdown' ? 'md' : ext;
  if (!Object.hasOwn(FILE_TYPES, real)) throw fail('kind');
  if (scanData(n).some((f: any) => f.severity === 'block')) throw new AppError(422, 'blocked', 'The file name looks like it contains a password, key or card number.');
  return { name: `${[...n.slice(0, dot)].slice(0, 100).join('').trim() || 'File'}.${real}`, ext: real };
}
/** Checks the file and takes out its text. The type comes from what is inside, so a renamed program is refused. */
export async function inspect(raw: Buffer, ext: string) {
  const w = new Worker(new URL('./extract.ts', import.meta.url), { workerData: { raw, ext }, resourceLimits: { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 32 }, env: {}, stdout: true, stderr: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    const r = await new Promise<any>((ok, no) => {
      timer = setTimeout(() => no(fail('too_big')), SECONDS * 1000);
      w.once('message', ok); w.once('error', (e: any) => no(fail(e?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'too_big' : 'unreadable'))); w.once('exit', () => no(fail('unreadable')));
    });
    if (r.bad) throw fail(r.bad);
    if (r.type !== ext) throw new AppError(415, 'bad_file', `What is inside this file is ${FILE_TYPES[r.type].name}. Rename it to end in .${r.type}, then add it again.`);
    if (r.secret) throw new AppError(422, 'blocked', 'This file looks like it contains a key, token or Social Security number, so it was not added. Remove it, then try again.');
    return { text: r.text as string, flags: [...r.flags, ...(r.cut ? ['cut'] : []), ...(r.text ? [] : ['no_text'])] as string[] };
  } finally { clearTimeout(timer); void w.terminate(); }
}
