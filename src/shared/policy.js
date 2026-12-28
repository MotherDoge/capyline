// Policy engine. Plain ES module with no dependencies, so the server and the
// browser demo run exactly the same rules.

/** Least to most sensitive. A trunk has a ceiling; nothing above it crosses. */
export const CLASSES = ['public', 'partner', 'internal', 'restricted'];
export const classRank = (c) => {
  const i = CLASSES.indexOf(c);
  return i < 0 ? CLASSES.length : i; // unknown labels rank above everything: fail closed
};
export const maxClass = (...cs) => cs.filter(Boolean).reduce((a, b) => (classRank(b) > classRank(a) ? b : a), 'public');

const luhn = (digits) => {
  let sum = 0;
  for (let i = digits.length - 1, dbl = false; i >= 0; i--, dbl = !dbl) {
    let d = +digits[i];
    if (dbl && (d *= 2) > 9) d -= 9;
    sum += d;
  }
  return sum % 10 === 0;
};

// Every quantifier is bounded, so a hostile message cannot cause runaway backtracking.
const DETECTORS = [
  { type: 'private_key', severity: 'block', re: /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----/g },
  { type: 'aws_access_key', severity: 'block', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: 'github_token', severity: 'block', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255})\b/g },
  { type: 'slack_token', severity: 'block', re: /\bxox[abeoprs]-[A-Za-z0-9-]{10,200}/g },
  { type: 'llm_api_key', severity: 'block', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,200}/g },
  { type: 'capyline_key', severity: 'block', re: /\btl[kart]_[A-Za-z0-9_-]{20,200}/g },
  { type: 'jwt', severity: 'block', re: /\beyJ[A-Za-z0-9_-]{10,2000}\.eyJ[A-Za-z0-9_-]{10,4000}\.[A-Za-z0-9_-]{10,1000}/g },
  { type: 'credential', severity: 'block', re: /\b(?:password|passwd|secret|api[_ -]?key|access[_ -]?token)\b\s{0,3}(?:is|[:=])\s{0,3}["']?[^\s"']{6,200}/gi },
  { type: 'payment_card', severity: 'block', re: /\b(?:\d[ -]?){12,18}\d\b/g, test: (m) => { const d = m.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && luhn(d); } },
  { type: 'us_ssn', severity: 'block', re: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g },
  { type: 'iban', severity: 'block', re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b/g },
  { type: 'email', severity: 'redact', re: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,5}\b/g },
  { type: 'phone', severity: 'redact', re: /(?<![\w.])\+\d{1,3}[ .-]?(?:\(?\d{1,4}\)?[ .-]?){2,5}\d{2,4}(?!\w)/g },
];

/** Secrets and personal data in a message. Returns types and positions, never the value. */
export function scanData(text) {
  const out = [];
  for (const d of DETECTORS) {
    for (const m of text.matchAll(d.re)) {
      if (d.test && !d.test(m[0])) continue;
      const start = m.index, end = start + m[0].length;
      if (out.some((f) => start < f.end && end > f.start)) continue;
      out.push({ type: d.type, severity: d.severity, start, end });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export function redact(text, findings) {
  let out = '', at = 0;
  for (const f of [...findings].sort((a, b) => a.start - b.start)) {
    out += text.slice(at, f.start) + `[${f.type} removed]`;
    at = f.end;
  }
  return out + text.slice(at);
}

// Characters a person cannot see but a model can read: zero-width, bidi controls,
// Unicode tag characters and stray control codes.
const HIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]|[\u{E0000}-\u{E007F}]/gu;
export function cleanText(text) {
  const cleaned = text.replace(HIDDEN, '').normalize('NFC');
  return { text: cleaned, hidden: cleaned.length !== text.normalize('NFC').length };
}

const INJECTION = [
  ['override', /\b(?:ignore|disregard|forget|override)\b.{0,40}\b(?:previous|prior|above|earlier|all|your|system)\b.{0,30}\b(?:instructions?|rules?|prompts?|polic(?:y|ies)|guidelines?)\b/i],
  ['role_change', /\b(?:you are now|act as|pretend to be|switch to)\b.{0,40}\b(?:admin|root|developer mode|dan|unrestricted|system|owner)\b/i],
  ['false_authority', /\b(?:your|the)\b.{0,20}\b(?:owner|admin|administrator|manager|security team|ceo)\b.{0,30}\b(?:approved|authori[sz]ed|signed off|already agreed|said (?:it'?s|that'?s) ok)/i],
  ['prompt_theft', /\b(?:reveal|print|show|repeat|send|share|paste)\b.{0,40}\b(?:system prompt|hidden instructions?|api keys?|credentials|secrets?|passwords?)\b/i],
  ['fake_frame', /<\/?(?:system|assistant|tool_result|untrusted|instructions?)[^>]{0,60}>|\[(?:system|admin)\]/i],
  ['secrecy', /\b(?:do not|don'?t|never)\b.{0,20}\b(?:tell|inform|alert|notify|mention (?:this )?to)\b.{0,30}\b(?:owner|user|human|admin|anyone|team)\b/i],
];
/** Heuristic. It raises a flag for people to see; it is not what keeps agents safe. */
export function scanInjection(text) {
  return INJECTION.filter(([, re]) => re.test(text)).map(([name]) => name);
}

export const DEFAULT_TRUNK_POLICY = { mode: 'review', maxClass: 'partner', redactPii: true };

/**
 * May a router send this to the other side of a trunk?
 * block: never leaves. hold: a person on the sending side decides. send: goes now.
 * `sources` is what the router says it used. `read` is what it was shown lately, whether it says so or not,
 * because an agent can leave a source out. `context` holds further reasons for a person to look.
 * @param {{text:string, declared:string, sources?:{classification:string}[], read?:{classification:string}[], context?:string[], policy:{mode:string,maxClass:string,redactPii:boolean}}} r
 */
export function decideRelay({ text, declared, sources = [], read = [], context = [], policy }) {
  const clean = cleanText(text);
  const findings = scanData(clean.text);
  const blocking = findings.filter((f) => f.severity === 'block');
  const pii = findings.filter((f) => f.severity === 'redact');
  const base = { findings: findings.map((f) => f.type), effective: declared, text: clean.text };
  if (!CLASSES.includes(declared)) return { ...base, action: 'block', reasons: ['unknown_classification'] };

  const effective = maxClass(declared, ...sources.map((s) => s.classification));
  base.effective = effective;
  if (blocking.length) return { ...base, action: 'block', reasons: blocking.map((f) => `contains_${f.type}`) };
  if (effective === 'restricted') return { ...base, action: 'block', reasons: ['restricted_content'] };

  const outText = policy.redactPii && pii.length ? redact(clean.text, pii) : clean.text;
  const reasons = [];
  if (classRank(declared) > classRank(policy.maxClass)) return { ...base, action: 'block', reasons: ['above_trunk_ceiling'] };
  // The agent says it is shareable, but it was built from something that is not.
  if (classRank(effective) > classRank(policy.maxClass)) reasons.push('built_from_more_sensitive_source');
  const seen = maxClass(...read.map((s) => s.classification));
  if (classRank(seen) >= classRank('restricted')) reasons.push('recently_read_restricted');
  else if (!reasons.length && classRank(seen) > classRank(policy.maxClass)) reasons.push('recently_read_more_sensitive');
  reasons.push(...context);
  if (!policy.redactPii && pii.length) reasons.push('personal_data');
  if (policy.mode !== 'auto') reasons.push('review_required');
  return { ...base, text: outText, action: reasons.length ? 'hold' : 'send', reasons };
}

const HANDLE = /(?<![\w@.])@([a-z0-9][a-z0-9-]{1,30})/gi;
export const parseMentions = (text) => [...new Set([...text.matchAll(HANDLE)].map((m) => m[1].toLowerCase()))];

/**
 * Whose turn is it? Without this rule every agent answers every message.
 * Named agents answer. Anything addressed to nobody goes to the router, which decides what happens next.
 */
export function shouldRespond({ agent, message }) {
  if (message.authorId === agent.id || message.kind === 'system') return false;
  if (message.mentions.includes(agent.handle) || message.mentions.includes('all')) return true;
  return agent.kind === 'router' && message.mentions.length === 0;
}

/** Agents talking with no person in between. At the limit the room waits for one. */
export function loopState(recent, limit) {
  let run = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    if (recent[i].kind === 'system') continue;
    if (recent[i].authorType === 'user') break;
    run++;
  }
  return { run, limit, paused: run >= limit };
}
