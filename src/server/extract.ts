// Checks a document and takes out its text. Runs in a worker of its own, with a time and memory limit, because files come from anywhere.
import { parentPort, workerData } from 'node:worker_threads';
import { inflateRawSync } from 'node:zlib';
import { cleanText, scanData, scanInjection } from '../shared/policy.js';

const MAX_CHARS = 400_000, MAX_ENTRY = 24 * 1024 * 1024, MAX_ALL = 48 * 1024 * 1024, MAX_PAGES = 300, MAX_ROWS = 5000;
class Bad extends Error {}
const unreadable = () => new Bad('unreadable');

/** Reads only the parts asked for, and never more than the limits, however small the zip looked. */
function zip(b: Buffer) {
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) if (b.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw unreadable();
  const at = new Map<string, { how: number; size: number; offset: number }>();
  let total = 0;
  for (let i = 0, p = b.readUInt32LE(end + 16), n = b.readUInt16LE(end + 10); i < n; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw unreadable();
    if (b.readUInt16LE(p + 8) & 1) throw new Bad('locked');
    const name = b.subarray(p + 46, p + 46 + b.readUInt16LE(p + 28)).toString('utf8');
    at.set(name, { how: b.readUInt16LE(p + 10), size: b.readUInt32LE(p + 20), offset: b.readUInt32LE(p + 42) });
    p += 46 + b.readUInt16LE(p + 28) + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  const read = (name: string) => {
    const e = at.get(name);
    if (!e || b.readUInt32LE(e.offset) !== 0x04034b50) return '';
    const from = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28), raw = b.subarray(from, from + e.size);
    const out = e.how === 0 ? raw : e.how === 8 ? inflateRawSync(raw, { maxOutputLength: MAX_ENTRY }) : null;
    if (!out || (total += out.length) > MAX_ALL) throw new Bad('too_big');
    return out.toString('utf8');
  };
  return { names: [...at.keys()], read };
}
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const plain = (s: string) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{2,4}));/gi, (m, x, d, n) => { if (n) return ENT[n] ?? m; const c = x ? parseInt(x, 16) : Number(d); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''; });

function word(xml: string) {
  let out = '', para = '', head = 0, item = false, cell = 0;
  for (const m of xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>|<w:pStyle w:val="(?:Heading|heading)\s?(\d)"|<(w:numPr)\b|<(\/?)w:(p|tc|tr)(?=[ >])[^>]*>/g)) {
    if (m[1] !== undefined) para += plain(m[1]);
    else if (m[2]) para += m[2] === 'tab' ? '\t' : '\n';
    else if (m[3]) head = Number(m[3]);
    else if (m[4]) item = true;
    else if (m[6] === 'tc') cell += m[5] ? -1 : 1;
    if (m[6] === 'p' && m[5]) { out += cell ? `${para} ` : `${head ? `${'#'.repeat(Math.min(head, 6))} ` : item && para ? '- ' : ''}${para}\n`; para = ''; head = 0; item = false; }
    if (m[6] === 'tc' && m[5]) out += '| ';
    if (m[6] === 'tr' && m[5]) out += '\n';
    if (out.length > MAX_CHARS) break;
  }
  return out + para;
}
const num = (s: string) => Number(/(\d+)\.xml$/.exec(s)?.[1] ?? 0);
function slides(z: ReturnType<typeof zip>) {
  let out = '';
  for (const n of z.names.filter((x) => /^ppt\/slides\/slide\d+\.xml$/.test(x)).sort((a, b) => num(a) - num(b))) {
    out += `## Slide ${num(n)}\n${[...z.read(n).matchAll(/<a:t>([^<]*)<\/a:t>|<\/(a:p)>/g)].map((m) => (m[2] ? '\n' : plain(m[1]))).join('').replace(/\n{2,}/g, '\n').trim()}\n\n`;
    if (out.length > MAX_CHARS) break;
  }
  return out;
}
function sheets(z: ReturnType<typeof zip>) {
  const texts = (x: string) => [...x.matchAll(/<t(?: [^>]*)?>([^<]*)<\/t>/g)].map((m) => plain(m[1])).join('');
  const shared = [...z.read('xl/sharedStrings.xml').matchAll(/<si>(.*?)<\/si>/gs)].map((m) => texts(m[1].replace(/<rPh\b.*?<\/rPh>/gs, '')));
  const rels = new Map([...z.read('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)].map((m) => [/\bId="([^"]+)"/.exec(m[0])?.[1], /\bTarget="([^"]+)"/.exec(m[0])?.[1] ?? '']));
  let out = '';
  for (const m of z.read('xl/workbook.xml').matchAll(/<sheet\b[^>]*>/g)) {
    const target = rels.get(/\br:id="([^"]+)"/.exec(m[0])?.[1]) ?? '', hidden = /\bstate="(?:hidden|veryHidden)"/.test(m[0]);
    out += `## Sheet: ${plain(/\bname="([^"]*)"/.exec(m[0])?.[1] ?? '')}${hidden ? ' (hidden in the file)' : ''}\n`;
    let rows = 0;
    for (const r of z.read(target.startsWith('/') ? target.slice(1) : `xl/${target}`).matchAll(/<row\b[^>]*>(.*?)<\/row>/gs)) {
      const line: string[] = [];
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>(.*?)<\/c>)/gs)) {
        const ref = /\br="([A-Z]{1,3})\d/.exec(c[1])?.[1], type = /\bt="(\w+)"/.exec(c[1])?.[1], v = /<v>([^<]*)<\/v>/.exec(c[2] ?? '')?.[1] ?? '';
        if (ref) { const col = [...ref].reduce((a, x) => a * 26 + x.charCodeAt(0) - 64, 0) - 1; while (line.length < Math.min(col, 200)) line.push(''); }
        line.push(type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? texts(c[2] ?? '') : type === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : plain(v));
      }
      if (line.some(Boolean)) out += `${line.map((x) => x.replace(/\s*\n\s*/g, ' ')).join('\t')}\n`;
      if (++rows >= MAX_ROWS) { out += `(only the first ${MAX_ROWS} rows are shown)\n`; break; }
      if (out.length > MAX_CHARS) return out;
    }
    out += '\n';
  }
  return out;
}
async function pdf(b: Buffer) {
  const { getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(b), { disableFontFace: true, useSystemFonts: false, stopAtErrors: false }).catch((e: Error) => { throw new Bad(e?.name === 'PasswordException' ? 'locked' : 'unreadable'); });
  let out = '', any = false;
  for (let n = 1; n <= Math.min(doc.numPages, MAX_PAGES) && out.length <= MAX_CHARS; n++) {
    const items = (await (await doc.getPage(n)).getTextContent()).items as { str?: string; hasEOL?: boolean }[], text = items.map((i) => `${i.str ?? ''}${i.hasEOL ? '\n' : ''}`).join('').trim();
    any ||= !!text;
    out += `## Page ${n}\n${text}\n\n`;
  }
  return { text: any ? out : '', cut: doc.numPages > MAX_PAGES };
}
function textOf(b: Buffer) {
  const enc = b[0] === 0xff && b[1] === 0xfe ? 'utf-16le' : b[0] === 0xfe && b[1] === 0xff ? 'utf-16be' : 'utf-8';
  let t: string;
  try { t = new TextDecoder(enc, { fatal: true }).decode(b); } catch { t = new TextDecoder('windows-1252').decode(b); }
  if (t.includes('\0')) throw unreadable();
  return t;
}
/** What the file really is. The name only has to agree. */
async function read(b: Buffer, ext: string): Promise<{ type: string; text: string; cut?: boolean }> {
  if (b.subarray(0, 1024).includes('%PDF-')) return { type: 'pdf', ...(await pdf(b)) };
  if (b.length > 4 && b.readUInt32LE(0) === 0x04034b50) {
    const z = zip(b), has = (n: string) => z.names.includes(n);
    if (z.names.some((n) => /vbaProject|\/activeX\/|macrosheets/i.test(n))) throw new Bad('macros');
    if (has('word/document.xml')) return { type: 'docx', text: word(z.read('word/document.xml')) };
    if (has('ppt/presentation.xml')) return { type: 'pptx', text: slides(z) };
    if (has('xl/workbook.xml')) return { type: 'xlsx', text: sheets(z) };
    throw new Bad('kind');
  }
  if (b.length > 4 && b.readUInt32BE(0) === 0xd0cf11e0) throw new Bad(['docx', 'xlsx', 'pptx'].includes(ext) ? 'locked' : 'old_office'); // an encrypted new file looks like an old one
  if (!['txt', 'md', 'csv', 'json'].includes(ext)) throw new Bad('kind');
  return { type: ext, text: textOf(b) };
}
const SECRET = new Set(['private_key', 'aws_access_key', 'github_token', 'slack_token', 'llm_api_key', 'capyline_key', 'jwt', 'us_ssn']);
try {
  const r = await read(Buffer.from(workerData.raw.buffer, workerData.raw.byteOffset, workerData.raw.byteLength), workerData.ext);
  const all = cleanText(r.text).text.replace(/\r\n?/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim(), text = all.slice(0, MAX_CHARS), found = scanData(text).map((f: any) => f.type as string);
  parentPort!.postMessage({ type: r.type, text, cut: !!r.cut || all.length > MAX_CHARS, secret: found.some((t: string) => SECRET.has(t)),
    flags: [...(scanInjection(text).length ? ['injection'] : []), ...(found.some((t: string) => ['credential', 'payment_card', 'iban'].includes(t)) ? ['may_hold_secrets'] : [])] });
} catch (e) { parentPort!.postMessage({ bad: e instanceof Bad ? e.message : (e as any)?.code === 'ERR_BUFFER_TOO_LARGE' ? 'too_big' : 'unreadable' }); }
