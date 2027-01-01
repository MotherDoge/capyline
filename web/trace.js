// Draws the handoffs: the list in the side panel, the line above the chat on phones, and the symbols under a message.
import { about, handoffs, isOpen, span, today } from './handoffs.js';

const WORDS = { waiting: 'Waiting', seen: 'Read', working: 'Working', done: 'Done', closed: 'No reply needed', quiet: 'Gone quiet', paused: 'Paused', needs: 'Needs you' };
// Every state has its own shape, so colour is never the only sign.
const SHAPE = {
  waiting: [['circle', { cx: 8, cy: 8, r: 5.5, 'stroke-dasharray': '2.6 1.9' }]],
  seen: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['circle', { cx: 8, cy: 8, r: 2, class: 'fill' }]],
  working: [['circle', { cx: 8, cy: 8, r: 5.5, class: 'faint' }], ['path', { d: 'M8 2.5A5.5 5.5 0 0 1 13.5 8', class: 'spin' }]],
  done: [['circle', { cx: 8, cy: 8, r: 7, class: 'fill' }], ['path', { d: 'M5 8.3l2.1 2.1L11.2 6', class: 'on' }]],
  closed: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['path', { d: 'M5.8 8h4.4' }]],
  quiet: [['path', { d: 'M8 2l6.3 11.4H1.7z' }], ['path', { d: 'M8 6.4v3' }], ['circle', { cx: 8, cy: 11.4, r: .5 }]],
  paused: [['path', { d: 'M5.5 4v8M10.5 4v8' }]],
  needs: [['circle', { cx: 8, cy: 8, r: 7, class: 'fill' }], ['circle', { cx: 8, cy: 6.2, r: 1.9, class: 'on solid' }], ['path', { d: 'M4.6 11.6a3.5 3.5 0 0 1 6.8 0', class: 'on' }]],
};

export function traceUi({ h, me, S, msgs, view, live, time, dialog, showMessage, go }) {
  const icon = (state) => h('svg', { viewBox: '0 0 16 16', class: `sym ${state}`, 'aria-hidden': 'true' }, SHAPE[state].map(([t, p]) => h(t, p)));
  const pill = (state, word = WORDS[state]) => h('span', { class: `pill ${state}` }, icon(state), word);
  const kind = (a) => (a.kind === 'router' ? 'router' : 'agent');
  const room = () => (view().kind === 'room' ? S().rooms.find((r) => r.id === view().id) : null);
  function list(r = room()) {
    if (!r?.joined) return [];
    const hops = handoffs({ messages: msgs(), agents: S().agents, room: r, working: live.working(r.id), quiet: (S().turns ?? []).filter((t) => t.roomId === r.id && t.stuck) });
    const asks = S().approvals.filter((a) => a.roomId === r.id).map((a) => ({ id: a.id, from: { id: a.agentId, name: a.agent }, to: null, state: 'needs', at: a.at, text: a.group ? `New group: ${a.group.name}` : a.rules ? `Change to ${a.rules.title ?? 'the shared rules'}` : a.text, approval: a }));
    return [...hops, ...asks].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  const person = (name) => h('span', { class: 'glyph person small', 'aria-hidden': 'true' }, (name || '?')[0].toUpperCase());
  const face = (who) => { const a = S().agents.find((x) => x.id === who?.id); return a ? live.face(a, a.name, kind(a), 'small') : person(who?.name ?? me().user.name); };
  /** One message to many agents is one line, with how far along it is. */
  function rows(hops) {
    const by = new Map();
    for (const x of hops) { const k = x.message?.id ?? x.id; by.set(k, [...(by.get(k) ?? []), x]); }
    return [...by.values()].flatMap((g) => (g.length > 2 ? [{ ...g[0], many: g, state: g.every((x) => !isOpen(x)) ? 'done' : g.some((x) => x.state === 'working') ? 'working' : g.find(isOpen).state }] : g));
  }
  function row(x) {
    const who = x.many ? `${x.many.length} agents` : x.to ? x.to.name : 'You', settled = x.many?.filter((y) => !isOpen(y)).length;
    const took = x.until ? span(Date.parse(x.until) - Date.parse(x.at)) : null;
    const when = x.state === 'done' && took ? `${time(x.at)}, took ${took}` : isOpen(x) && Date.now() - Date.parse(x.at) >= 60_000 ? `${time(x.at)}, ${span(Date.now() - Date.parse(x.at))} so far` : time(x.at);
    const word = x.many ? (settled === x.many.length ? 'Done' : `${settled} of ${x.many.length}`) : WORDS[x.state];
    return h('li', { class: `hop ${x.state}` }, h('button', { class: 'hop-go', 'aria-label': `${x.from.name} to ${who}: ${word}. ${x.approval ? 'Decide' : 'Show the message'}`, onclick: (e) => { e.currentTarget.closest('dialog')?.close(); if (x.approval) return go({ kind: 'needs' }); document.querySelector('.panel')?.classList.remove('open'); showMessage((x.answer ?? x.message).id); } },
      x.many ? h('span', { class: 'glyph agent small', 'aria-hidden': 'true' }, String(x.many.length)) : face(x.to),
      h('span', { class: 'hop-who' }, h('b', {}, x.from.name), h('i', { 'aria-hidden': 'true' }, ' → '), h('b', {}, who)), pill(x.state, word),
      h('span', { class: 'hop-what' }, about(x.text ?? x.message?.text ?? '', x.many ? undefined : x.to?.handle) || 'Pictures or files'), x.doing && h('span', { class: 'hop-now' }, x.doing), h('span', { class: 'hop-when' }, when)));
  }
  const trail = (items) => h('ol', { class: 'hops' }, items.map(row));
  function everything() { const all = rows(list()).reverse(); dialog('Handoffs', [h('p', { class: 'hint' }, 'Newest first, from the messages loaded here. Press one to see it in the chat.'), trail(all)], { wide: true }); }

  const PARTS = {
    panel() {
      const hops = list(), all = rows(hops), open = all.filter((x) => isOpen(x)).length, sum = today(hops.filter((x) => x.to)), SHOW = 7;
      // Open ones always show, even when they are old.
      const pick = new Set([...all.filter(isOpen).slice(-SHOW), ...all.slice(-SHOW)]), some = all.filter((x) => pick.has(x)).slice(-SHOW - 3);
      return h('div', { class: 'trace', 'data-trace': 'panel' },
        h('section', {}, h('div', { class: 'row between' }, h('h2', {}, 'Handoffs'), h('span', { class: 'hint' }, !all.length ? '' : open ? `${open} open` : 'All done')),
          all.length ? trail(some) : h('p', { class: 'hint' }, 'When someone tags an agent, you can follow it here.'), all.length > some.length && h('div', {}, h('button', { class: 'small', onclick: everything }, `Show all ${all.length}`))),
        sum.length > 0 && h('section', {}, h('h2', {}, 'Today'), h('ul', { class: 'sums' }, sum.map((r) => h('li', {}, live.face(r.agent, r.agent.name, kind(r.agent), 'small'), h('b', {}, r.agent.name), h('span', { class: 'hint' }, [`${r.done} answered`, r.open && `${r.open} open`, r.usual !== undefined && `usually ${span(r.usual)}`].filter(Boolean).join(', ')))))));
    },
    strip() {
      const all = rows(list()), open = all.filter(isOpen), x = open.find((y) => y.state === 'needs') ?? open.find((y) => y.state === 'working') ?? open.at(-1) ?? all.at(-1);
      if (!x) return h('div', { 'data-trace': 'strip', hidden: true });
      const who = x.many ? `${x.many.length} agents` : x.to?.name ?? 'You';
      return h('button', { class: `strip ${x.state}`, id: 'strip', 'data-trace': 'strip', onclick: (e) => { e.stopPropagation(); document.querySelector('.panel')?.classList.add('open'); document.querySelector('.panel')?.scrollTo(0, 0); } },
        h('span', { class: 'strip-who' }, h('b', {}, x.from.name), h('i', { 'aria-hidden': 'true' }, ' → '), h('b', {}, who)), pill(open.length ? x.state : 'done', x.many && open.length ? undefined : WORDS[open.length ? x.state : 'done']), h('span', { class: 'hint' }, open.length > 1 ? `${open.length} open` : ''));
    },
    rail() {
      return h('div', { class: 'team', 'data-trace': 'rail' }, S().agents.filter((a) => a.status !== 'revoked').slice(0, 10).map((a) => { const p = presence(a); return h('button', { class: 'nav mate', id: `mate-${a.id}`, title: p.long, 'aria-label': `${a.name}, ${p.long}`, onclick: () => go({ kind: 'people' }) }, live.face(a, a.name, kind(a), 'small'), h('span', {}, a.name), h('i', { class: `dot ${p.state}` })); }));
    },
    message(el) { return handed(msgs().find((m) => m.id === el.dataset.id)) ?? h('span', { hidden: true, 'data-trace': 'message', 'data-id': el.dataset.id }); },
  };
  /** Working now, here in the last ten minutes, asleep until something wakes it, or paused. */
  function presence(a) {
    const busy = S().rooms.some((r) => live.working(r.id).some((w) => w.agentId === a.id)), ago = a.last_checked_at ? Date.now() - Date.parse(a.last_checked_at) : Infinity;
    if (a.status === 'paused') return { state: 'paused', long: 'paused' };
    if (busy) return { state: 'busy', long: 'working now' };
    return ago < 600_000 ? { state: 'here', long: 'here now' } : { state: 'away', long: ago === Infinity ? 'not connected yet' : `last here ${span(ago)} ago` };
  }
  /** Under a message that hands out work: who has it, and how it stands. */
  function handed(m) {
    if (!m || view().kind !== 'room') return null;
    const hops = list().filter((x) => x.message?.id === m.id);
    if (!hops.length || (hops.length === 1 && hops[0].state === 'done')) return null; // the answer below says it
    return h('div', { class: 'handed', 'data-trace': 'message', 'data-id': m.id, role: 'group', 'aria-label': 'Who has this' }, hops.map((x) => h(x.answer ? 'button' : 'span', { class: `hand ${x.state}`, title: x.answer ? 'Show the answer' : undefined, onclick: x.answer ? () => showMessage(x.answer.id) : undefined }, live.face(x.to, x.to.name, kind(x.to), 'tiny'), h('b', {}, x.to.name), pill(x.state))));
  }
  /** When only who is working has changed. */
  function paint() { for (const el of document.querySelectorAll('[data-trace]')) { const on = document.activeElement?.id, next = PARTS[el.dataset.trace](el); el.replaceWith(next); if (on && next.id === on) next.focus({ preventScroll: true }); } }
  setInterval(paint, 60_000);
  const stack = (agents, people) => h('div', { class: 'stack', role: 'img', 'aria-label': `${agents.length} agents and ${people.length} ${people.length === 1 ? 'person' : 'people'}` }, [...people.map((p) => person(p.name)), ...agents.map((a) => live.face(a, a.name, kind(a), 'small'))].slice(0, 6), agents.length + people.length > 6 && h('span', { class: 'glyph agent small' }, `+${agents.length + people.length - 6}`));
  return { panel: PARTS.panel, strip: PARTS.strip, rail: PARTS.rail, handed, paint, stack, list };
}
