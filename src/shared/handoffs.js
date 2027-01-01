// Handoffs: who passed the turn to whom, and where it stands. Built from what the group already records, so nothing is guessed.
import { shouldRespond } from './policy.js';

/** Every handoff in these messages, oldest first. Pure, so it can be tested without a browser. */
export function handoffs({ messages, agents, room, working = [], quiet = [] }) {
  const members = room.agent_ids.map((id) => agents.find((a) => a.id === id)).filter(Boolean), seen = new Map((room.agent_seen ?? []).map((x) => [x.id, x]));
  const byId = new Map(messages.map((m) => [m.id, m])), out = [];
  for (const m of messages) {
    if (m.kind === 'system' || !(m.authorType === 'user' || m.mentions?.length)) continue; // an agent talking to nobody in particular hands nothing over
    for (const a of members) {
      if (!shouldRespond({ agent: a, message: { ...m, mentions: m.mentions ?? [] } })) continue;
      const s = seen.get(a.id) ?? {}, seq = Number(m.seq);
      if (s.joined && Date.parse(s.joined) > Date.parse(m.at)) continue; // it joined later
      const later = messages.filter((x) => x.authorId === a.id && Number(x.seq) > seq), reply = later.find((x) => x.replyTo?.id === m.id);
      const emoji = (m.reactions ?? []).filter((r) => r.names.includes(a.name)).map((r) => r.emoji), settled = Number(s.handled ?? 0) >= seq || (s.done ?? []).map(Number).includes(seq);
      const answer = reply ?? (settled ? later.find((x) => !byId.has(x.replyTo?.id)) : undefined), live = working.find((w) => w.agentId === a.id);
      const state = answer ? 'done' : settled || emoji.some((e) => e !== '👀') ? 'closed' : a.status === 'paused' ? 'paused' : live ? 'working'
        : quiet.some((t) => t.agentId === a.id && !t.trunkId) ? 'quiet' : emoji.includes('👀') ? 'working' : Number(s.read ?? 0) >= seq ? 'seen' : 'waiting';
      out.push({ id: `${m.id}:${a.id}`, message: m, from: { id: m.authorId, name: m.authorName, person: m.authorType === 'user' }, to: a, state, answer, at: m.at, until: answer?.at, doing: state === 'working' ? live?.steps.at(-1) : undefined });
    }
  }
  // An agent with several things open is shown working on the newest only. What it has in hand exactly, we can't tell.
  const busy = new Set();
  for (const x of [...out].reverse()) {
    if (x.state !== 'working' || !x.doing) continue;
    if (busy.has(x.to.id)) { x.state = Number(seen.get(x.to.id)?.read ?? 0) >= Number(x.message.seq) ? 'seen' : 'waiting'; x.doing = undefined; }
    busy.add(x.to.id);
  }
  return out;
}
export const isOpen = (h) => ['waiting', 'seen', 'working', 'quiet', 'paused', 'needs'].includes(h.state);
/** What the handoff is about, without the names. In "@ana do this. @ben do that", each gets their own part. */
export function about(text, handle) {
  const parts = text.split(/(?=@[a-z0-9])/i), mine = handle && parts.filter((p) => p.slice(1).toLowerCase().match(/^[a-z0-9-]+/)?.[0] === handle && p.slice(handle.length + 1).replace(/[^\p{L}\p{N}]/gu, '').length > 3);
  const t = (mine?.length ? mine.join(' ') : text).replace(/@[a-z0-9][a-z0-9-]{1,30}[,:]?/gi, ' ').replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim().replace(/^[,.:;–-]+\s*/, '');
  const say = t.charAt(0).toUpperCase() + t.slice(1);
  return say.length > 90 ? `${say.slice(0, 88).trimEnd()}…` : say;
}
export function span(ms) {
  const s = Math.max(0, ms) / 1000;
  return s < 60 ? 'under a minute' : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`;
}
/** Today, per agent: how much it answered, what is still open, and how long it usually took. */
export function today(list, now = Date.now()) {
  const start = new Date(now).setHours(0, 0, 0, 0), rows = new Map();
  for (const x of list) {
    if (Date.parse(x.at) < start) continue;
    const r = rows.get(x.to.id) ?? { agent: x.to, done: 0, open: 0, took: [] };
    if (x.state === 'done') { r.done++; r.took.push(Date.parse(x.until) - Date.parse(x.at)); } else if (isOpen(x)) r.open++;
    rows.set(x.to.id, r);
  }
  return [...rows.values()].filter((r) => r.done || r.open).map((r) => ({ ...r, usual: r.took.sort((a, b) => a - b)[r.took.length >> 1] })).sort((a, b) => b.done - a.done);
}
