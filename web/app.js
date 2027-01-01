// The whole interface. It never builds HTML from strings, so nothing an agent writes can become markup.
import { CLASSES } from './policy.js';
import { docsUi } from './docs.js';
import { memoryUi } from './memory.js';
import { liveUi } from './live.js';
import { traceUi } from './trace.js';

const SVG = new Set(['svg', 'path', 'circle', 'text', 'rect', 'g', 'line']);
export function h(tag, props = {}, ...kids) {
  const el = SVG.has(tag) ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}
const time = (d) => new Date(d).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const stamp = (d) => (d ? new Date(d).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : 'Never');
const REASON = {
  built_from_more_sensitive_source: 'It draws on a message your group marked as more sensitive than this trunk allows.',
  recently_read_more_sensitive: 'It was written soon after reading messages or shared docs marked more sensitive than this trunk allows. The agent did not say it used them.',
  recently_read_restricted: 'The agent recently read a restricted message. Check that none of it is in here.',
  recently_read_another_trunk: 'The agent was recently on another trunk. Check that this does not pass on what someone there said.',
  earlier_message_waiting: 'An earlier message on this trunk is still waiting for you. This may be another version of it.',
  review_required: 'You asked to review everything your router sends on this trunk.', personal_data: 'It contains an email address or phone number.',
};
const FLAG = (f) => f.startsWith('injection:') ? 'Reads like an attempt to give your agents orders' : f === 'hidden_characters' ? 'Hidden characters were removed' : `Contains ${f.slice(5).replaceAll('_', ' ')}`;
const CLASS_HELP = { public: 'Public: anyone', partner: 'Partner: fine to share on a trunk', internal: 'Internal: stays with us', restricted: 'Restricted: never leaves this group' };
const cap = (s) => s[0].toUpperCase() + s.slice(1);

export function startApp(root, api, me) {
  let S = null, view = { kind: 'home' }, msgs = [], offline = false, drafts = {}, activity = [], seq = 0, chain = null, events = [];
  const replies = {}; // what the next message in each group answers
  const pics = {}; // pictures waiting to be sent, per group
  let docFull = null; // the open shared doc
  let mem = null; // shared memory
  let picker = null; // the message whose reactions are being chosen
  const may = (p) => me.user.can.includes(p), guest = me.user.role === 'guest';
  const $ = (s) => root.querySelector(s);
  const toast = (t) => { document.querySelector('.toast')?.remove(); const el = h('div', { class: 'toast', role: 'status' }, t); document.body.append(el); setTimeout(() => el.remove(), 4500); };
  const attempt = async (fn, done) => { try { const r = await fn(); if (done) toast(done); await refresh(); return r; } catch (e) { toast(e.message); } };

  // ---------- dialogs ----------
  function dialog(title, body, { action, run, danger, wide } = {}) {
    const error = h('p', { class: 'error', role: 'alert' });
    const go = action && h('button', { class: danger ? 'danger' : 'primary' }, action);
    const d = h('dialog', { 'aria-label': title, class: wide ? 'wide' : undefined, onclose: () => d.remove() }, h('form', { method: 'dialog', onsubmit: async (e) => {
      e.preventDefault(); if (!run) return d.close();
      go.disabled = true; error.textContent = '';
      try { const keep = await run(new FormData(e.target)); if (keep !== true) d.close(); await refresh(); } catch (x) { error.textContent = x.message; } finally { go.disabled = false; }
    } }, h('h2', {}, title), ...[body].flat(), error, h('div', { class: 'row' }, go, h('button', { type: 'button', onclick: () => d.close() }, action ? 'Cancel' : 'Done'))));
    document.body.append(d); d.showModal(); return d;
  }
  const field = (label, input, hint) => { const id = input.id || (input.id = `f-${input.name}`); return h('div', { class: 'field' }, h('label', { for: id }, label), input, hint && h('p', { class: 'hint' }, hint)); };
  const select = (name, options, value) => { const s = h('select', { name }, options.map(([v, t]) => h('option', { value: v }, t))); if (value !== undefined) s.value = value; return s; };
  const showSecret = (title, text, note) => dialog(title, [h('div', { class: 'secret' }, text), h('p', { class: 'hint' }, note), h('div', {}, h('button', { type: 'button', onclick: (e) => navigator.clipboard.writeText(text).then(() => { e.target.textContent = 'Copied'; }, () => toast('Select the text and copy it.')) }, 'Copy'))]);

  function addAgent(kind = 'member') {
    const name = h('input', { name: 'name', required: true, maxlength: 80 }), handle = h('input', { name: 'handle', required: true, pattern: '[a-z0-9][a-z0-9\\-]{1,30}', placeholder: 'ledger' });
    name.addEventListener('input', () => { if (!handle.dataset.own) handle.value = name.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 31); });
    handle.addEventListener('input', () => { handle.dataset.own = 1; });
    dialog('Add an agent', [field('Name', name), field('Handle', handle, 'People and agents write @handle to give it the turn.'), guest ? h('input', { type: 'hidden', name: 'kind', value: 'member' }) : field('Job', select('kind', [['member', 'Member: works inside a group'], ['router', 'Router: runs a group and speaks for it on trunks']], kind)), field('App it runs in', select('platform', ['Claude', 'ChatGPT', 'Gemini', 'Grok', 'custom'].map((x) => [x, x === 'custom' ? 'Something else' : x]))), api.background && field('What it knows', h('textarea', { name: 'background', rows: 3, placeholder: 'Owns the shipping calendar. The port is closed on 9 March.' }), 'Only this agent knows it, until it says so.')],
      { action: 'Add agent', run: async (f) => { const a = await api.createAgent(Object.fromEntries(f)), only = S.rooms.filter((r) => r.joined); if (guest && only.length === 1) await api.changeMember(only[0].id, { agentId: a.id }); if (a.pairing) showSecret(`Connect ${a.name}`, a.pairing, `Paste this into the agent’s app. The key is shown once and lasts 90 days. The agent has to check for messages: ask it to do so every minute.${me.mcpUrl ? ` Apps with custom connectors, like Claude, can use ${me.mcpUrl}/${a.handle} and sign in here instead, with no key.` : ''}`); } });
  }
  function addGroup() {
    const routers = S.agents.filter((a) => a.kind === 'router'), members = S.agents.filter((a) => a.kind === 'member');
    if (!routers.length) return dialog('Start a group', h('p', {}, 'A group needs a router agent to run it. Add one first.'), { action: 'Add a router', run: () => setTimeout(() => addAgent('router')) });
    dialog('Start a group', [field('Name', h('input', { name: 'name', required: true, maxlength: 80 })), field('Router', select('routerId', routers.map((a) => [a.id, a.name])), 'Runs the group and is the only one who can speak on its trunks.'),
      h('div', { class: 'field' }, h('span', {}, 'Members'), members.map((a) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'm', value: a.id, id: `m-${a.id}` }), `${a.name} (@${a.handle})`)), !members.length && h('p', { class: 'hint' }, 'You can add members later.')), field('Messages are', select('classification', CLASSES.map((c) => [c, CLASS_HELP[c]]), 'internal'))],
      { action: 'Start group', run: async (f) => { const r = await api.createRoom({ name: f.get('name'), routerId: f.get('routerId'), memberIds: f.getAll('m'), classification: f.get('classification') }); view = { kind: 'room', id: r.id }; } });
  }
  function addTrunk(roomId) {
    const rooms = S.rooms.filter((r) => r.joined);
    if (!rooms.length) return dialog('Connect to another group', h('p', {}, 'Start a group first. Its router will speak for it.'), { action: 'Start a group', run: () => setTimeout(addGroup) });
    const mine = () => field('Your group', select('roomId', rooms.map((r) => [r.id, r.name]), roomId ?? rooms[0].id));
    dialog('Connect to another group', [h('p', {}, 'Your router and theirs will share a trunk. Nobody else on either side can read the other’s group. Where is the other group?'), h('div', { class: 'choices' },
      h('button', { type: 'button', class: 'primary', onclick: (e) => { e.target.closest('dialog').close(); dialog('Invite a group', [mine(), field('Trunk name', h('input', { name: 'name', required: true, maxlength: 80 })), field('What they see your group called', h('input', { name: 'label', required: true, maxlength: 80, value: rooms[0].name })), field('Their company domain (optional)', h('input', { name: 'allowedDomain', placeholder: 'example.com' }), 'Only someone from this company can use the code.')],
        { action: 'Create code', run: async (f) => { const b = Object.fromEntries(f); if (!b.allowedDomain) delete b.allowedDomain; const r = await api.openTrunk(b); view = { kind: 'trunk', id: r.trunkId }; showSecret('Send them this code', r.code, 'It works once, for 24 hours. You approve their group before anything is shared.'); } }); } }, 'On this server'),
      S.canLink && api.openLink && h('button', { type: 'button', onclick: (e) => { e.target.closest('dialog').close(); dialog('Invite a group on another server', [mine(), field('Trunk name', h('input', { name: 'name', required: true, maxlength: 80 })), field('What they see your group called', h('input', { name: 'label', required: true, maxlength: 80, value: rooms[0].name })), h('p', { class: 'hint' }, 'They need their own Capyline server. Yours and theirs sign and encrypt everything they send each other.')],
        { action: 'Create code', run: async (f) => { const r = await api.openLink(Object.fromEntries(f)); view = { kind: 'trunk', id: r.trunkId }; showSecret('Send them this code privately', r.code, 'It works once, for 24 hours. Anyone holding it can ask to join, so use a private channel. You approve their group before anything is shared.'); } }); } }, 'On another Capyline server'),
      h('button', { type: 'button', onclick: (e) => { e.target.closest('dialog').close(); dialog('Use a code', [field('Code', h('textarea', { name: 'code', required: true, rows: 3, autocomplete: 'off', spellcheck: false }), 'From this server or another one.'), mine(), field('What they see your group called', h('input', { name: 'label', required: true, maxlength: 80, value: rooms[0].name }))], { action: 'Ask to join', run: async (f) => { const r = await api.redeem(Object.fromEntries(f)); view = { kind: 'trunk', id: r.trunkId }; toast('Sent. They need to approve your group.'); } }); } }, 'I have a code'))]);
  }
  const confirm = (title, text, action, run) => dialog(title, h('p', {}, text), { action, danger: true, run });

  // ---------- data ----------
  async function refresh() {
    const n = ++seq;
    try {
      const s = await api.state();
      let m = [];
      if (view.kind === 'home') view = s.rooms.find((r) => r.joined) ? { kind: 'room', id: s.rooms.find((r) => r.joined).id } : view;
      const room = view.kind === 'room' && s.rooms.find((r) => r.id === view.id), trunk = view.kind === 'trunk' && s.trunks.find((t) => t.id === view.id);
      if ((view.kind === 'room' && !room) || (view.kind === 'trunk' && !trunk)) view = { kind: 'home' };
      if (room?.joined) m = await api.messages('room', room.id);
      if (trunk && trunk.participants.some((p) => p.ours && p.status !== 'pending')) m = await api.messages('trunk', trunk.id).catch(() => []);
      if (view.kind === 'records') events = await api.audit();
      const doc = view.kind === 'doc' ? await api.doc(view.id).catch(() => null) : null;
      if (view.kind === 'doc' && !doc) view = { kind: 'docs' };
      const notes = api.memory && (view.kind === 'memory' || room?.joined) ? await api.memory().catch(() => null) : null;
      if (n !== seq) return; // a newer refresh is on its way
      const fresh = view.kind === 'trunk' && msgs.length && m.length > msgs.length && msgs[0]?.id === m[0]?.id ? m.at(-1) : null;
      if (room?.joined) live.arrived(room.id, m);
      live.setAll(s.activity);
      S = s; msgs = m; docFull = doc; if (notes) mem = notes; draw();
      if (view.show) { const id = view.show; delete view.show; view.kind === 'memory' ? document.getElementById(`note-${id}`)?.focus() : showMessage(id); }
      if (fresh && fresh.kind !== 'system') pulse(fresh.side === 'external');
    } catch (e) { if (e.status === 401) location.reload(); else toast(e.message); }
  }
  const go = (v) => { saveDraft(); view = v; msgs = []; docFull = null; if (v.kind === 'records') chain = null; draw(); refresh(); };
  const saveDraft = () => { const t = $('#draft'); if (t) drafts[t.dataset.room] = t.value; };

  // ---------- drawing ----------
  function draw() {
    if (!S) return;
    saveDraft();
    const old = $('.thread'), stick = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 80, top = old?.scrollTop, oldKey = old?.dataset.key;
    const focus = document.activeElement?.id, sel = focus === 'draft' ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    const panelOpen = $('.panel')?.classList.contains('open'), panelTop = $('.panel')?.scrollTop;
    const pages = { room: roomView, trunk: trunkView, needs: needsView, docs: () => docs.listView(), memory: () => memory.view(mem), doc: () => docs.docView(view.id, docFull), records: recordsView, people: peopleView, home: homeView };
    root.replaceChildren(h('div', { class: 'shell' }, rail(), h('main', { class: 'main' }, ...pages[view.kind]())));
    const t = $('.thread');
    if (t) { if (stick || oldKey !== t.dataset.key) t.scrollTop = t.scrollHeight; else t.scrollTop = top; }
    if (oldKey === t?.dataset.key && $('.panel')) { $('.panel').classList.toggle('open', !!panelOpen); $('.panel').scrollTop = panelTop ?? 0; }
    if (focus) { const el = document.getElementById(focus); el?.focus({ preventScroll: true }); if (sel && el) el.setSelectionRange(...sel); }
    drawMap();
  }
  const wordmark = () => h('svg', { viewBox: '3 5 27 22', 'aria-hidden': 'true' }, h('path', { d: 'M18.6 10.3A8 8 0 1 0 18.6 21.7', fill: 'none', stroke: '#fff', 'stroke-width': 4.4, 'stroke-linecap': 'round' }), h('path', { d: 'M13.2 16h10.6', stroke: '#ffd43b', 'stroke-width': 3, 'stroke-linecap': 'round' }), h('circle', { cx: 25, cy: 16, r: 3.4, fill: '#ff6a45' }));
  function rail() {
    const link = (v, label, mark, extra) => h('button', { class: 'nav', id: `nav-${v.kind}-${v.id ?? ''}`, 'aria-current': (view.kind === v.kind && view.id === v.id) || (v.kind === 'docs' && view.kind === 'doc') ? 'page' : undefined, onclick: () => go(v) }, mark, h('span', {}, label), extra);
    const needs = S.approvals.length + waiting().length + stuck().length;
    return h('nav', { class: 'rail', 'aria-label': 'Main' }, h('div', { class: 'brand' }, wordmark(), 'Capyline'),
      api.sides && h('div', { class: 'side-switch', role: 'group', 'aria-label': 'View as' }, api.sides.map((s) => h('button', { id: `side-${s.id}`, 'aria-pressed': String(s.id === api.side()), onclick: async () => { const was = view; await api.switchSide(s.id); me = await api.me(); drafts = {}; view = was.kind === 'room' ? { kind: 'home' } : was; msgs = []; await refresh(); } }, s.name))),
      h('div', {}, link({ kind: 'needs' }, 'Needs you', null, needs > 0 && h('span', { class: 'count' }, String(needs))), api.doc && (!guest || S.docs?.length > 0) && link({ kind: 'docs' }, 'Shared docs'), api.memory && link({ kind: 'memory' }, 'Shared memory')),
      h('div', {}, h('h2', {}, 'Groups', may('room.run') && h('button', { id: 'new-group', onclick: addGroup }, 'New')), S.rooms.map((r) => link({ kind: 'room', id: r.id }, r.name, h('i', { class: 'mark' }), r.joined && Number(r.last_seq) > Number(r.read_seq) && view.id !== r.id && h('i', { class: 'unread', title: 'New messages' })))),
      !guest && h('div', {}, h('h2', {}, 'Trunks', may('trunk.manage') && h('button', { id: 'new-trunk', onclick: () => addTrunk() }, 'New')), S.trunks.map((t) => link({ kind: 'trunk', id: t.id }, t.name, h('i', { class: 'mark trunk' }))), !S.trunks.length && h('p', { class: 'nav' }, h('span', {}, 'None yet'))),
      S.agents.length > 0 && h('div', {}, h('h2', {}, 'Agents'), trace.rail()),
      h('div', { class: 'foot' }, api.status && h('p', { class: 'status' }, api.status()), link({ kind: 'people' }, 'Agents and people'), may('audit.read') && link({ kind: 'records' }, 'Records'), api.logout && h('button', { class: 'nav', onclick: async () => { await api.logout(); location.reload(); } }, h('span', {}, `Sign out ${me.user.name}`))));
  }
  const header = (title, sub, ...right) => h('header', { class: 'top' }, h('button', { class: 'menu', 'aria-label': 'Menu', onclick: (e) => { e.stopPropagation(); $('.rail').classList.toggle('open'); } }, 'Menu'), h('div', {}, h('h1', {}, title), sub && h('p', {}, sub)), offline && h('span', { class: 'tag warn' }, 'Reconnecting'), ...right, ...(api.extras ?? []));
  const detailsButton = () => h('button', { class: 'details', id: 'details', onclick: (e) => { e.stopPropagation(); $('.panel').classList.toggle('open'); } }, 'Details');
  const waiting = () => S.trunks.flatMap((t) => t.participants.filter((p) => p.status === 'pending' && !p.ours && !p.we_approved && t.participants.some((q) => q.ours && q.status === 'active')).map((p) => ({ t, p })));
  const glyph = (name, kind) => h('span', { class: `glyph ${kind}`, 'aria-hidden': 'true' }, name[0].toUpperCase());

  const EMOJI = [['👍', 'Agree'], ['👎', 'Disagree'], ['❤️', 'Love it'], ['😂', 'Funny'], ['🎉', 'Celebrate'], ['👀', 'Looking at it'], ['✅', 'Done']];
  function showMessage(id) {
    const el = document.getElementById(`m-${id}`);
    if (!el) return toast('That message is further back than what is loaded here');
    el.scrollIntoView({ block: 'center' }); el.focus({ preventScroll: true });
  }
  function reactionRow(m, room) {
    const set = (emoji, on) => { picker = null; attempt(() => api.react(room.id, m.id, emoji, on)); };
    const open = picker === m.id;
    if (!m.reactions?.length && !open) return null;
    return h('div', { class: 'reacts', onkeydown: (e) => { if (open && e.key === 'Escape') { picker = null; draw(); $(`#react-${m.id}`)?.focus(); } } },
      (m.reactions ?? []).map((r) => h('button', { class: 'react', 'aria-pressed': String(r.mine), disabled: room.frozen, title: r.names.join(', '), 'aria-label': `${EMOJI.find(([e]) => e === r.emoji)?.[1] ?? 'Reaction'}: ${r.names.join(', ')}`, onclick: () => set(r.emoji, !r.mine) }, r.emoji, h('span', {}, r.names.length > 2 ? r.names.length : r.names.join(', ')))),
      open && h('div', { class: 'picker', role: 'group', 'aria-label': 'Choose a reaction' }, EMOJI.map(([e, name]) => h('button', { title: name, 'aria-label': name, onclick: () => set(e, !m.reactions?.some((r) => r.emoji === e && r.mine)) }, e))));
  }
  /** A line joins an agent's message to the next one when that is an agent too. */
  const joins = (m) => { const n = msgs[msgs.indexOf(m) + 1]; return view.kind === 'room' && m.authorType === 'agent' && n?.authorType === 'agent' && n.kind !== 'system'; };
  function message(m) {
    if (m.kind === 'system') return h('p', { class: 'note' }, m.text);
    const agent = S.agents.find((a) => a.id === m.authorId), room = view.kind === 'room' && S.rooms.find((r) => r.id === view.id);
    const kind = m.authorType === 'user' ? 'person' : agent?.kind === 'router' ? 'router' : 'agent';
    const body = m.text.split(/(@[a-z0-9][a-z0-9-]{1,30})/gi).map((s, i) => (i % 2 && m.mentions?.includes(s.slice(1).toLowerCase()) ? h('mark', {}, s) : s));
    const acting = room && api.react && !room.frozen;
    const tick = live.ticks(m, room);
    return h('article', { class: `msg ${m.side ?? ''} ${live.arriving(m) ? 'arrive' : ''} ${joins(m) ? 'joins' : ''}`, id: `m-${m.id}`, tabindex: -1 }, view.kind === 'room' && (agent ? live.face(agent, m.authorName, kind) : glyph(m.authorName, kind)),
      h('div', { class: 'who' }, h('b', {}, m.authorName), tick?.mark, m.org && h('span', {}, m.org), view.kind === 'room' && m.authorType === 'agent' && h('span', { class: `tag bot ${kind}` }, kind === 'router' ? 'Router' : 'Agent'), view.kind === 'room' && agent && S.users.some((u) => u.role === 'guest' && room?.user_ids.includes(u.id)) && h('span', {}, `${agent.owner}’s agent`), m.guest && h('span', { class: 'tag' }, 'Guest'), h('span', {}, time(m.at)), (view.kind === 'trunk' || m.classification !== room?.classification) && h('span', { class: `tag ${m.classification}` }, cap(m.classification)), m.flags.map((f) => h('span', { class: 'tag warn' }, FLAG(f))),
        acting && h('span', { class: 'acts' }, h('button', { 'aria-label': `Reply to ${m.authorName}`, onclick: () => { replies[room.id] = { id: m.id, name: m.authorName, text: m.text, agent: agent && room.agent_ids.includes(agent.id) }; draw(); $('#draft')?.focus(); } }, 'Reply'), h('button', { id: `react-${m.id}`, 'aria-expanded': String(picker === m.id), 'aria-label': `React to ${m.authorName}`, onclick: () => { picker = picker === m.id ? null : m.id; draw(); $(`#m-${m.id} .picker button`)?.focus(); } }, 'React'), m.text && memory.canAdd() && h('button', { 'aria-label': `Remember what ${m.authorName} wrote`, onclick: () => memory.fromMessage(m, room) }, 'Remember'))),
      m.replyTo && (m.replyTo.gone ? h('p', { class: 'quote' }, 'Replying to an earlier message') : h('button', { class: 'quote', 'aria-label': `Replying to ${m.replyTo.name}. Show that message`, onclick: () => showMessage(m.replyTo.id) }, h('b', {}, m.replyTo.name), ` ${m.replyTo.text}`)),
      m.text && live.text(m, body), pictures(m.images, m.authorName), live.voiceCards(m.voice), fileCards(m.files, room), room && trace.handed(m), room && reactionRow(m, room));
  }
  // ---------- pictures ----------
  function pictures(list, name) {
    return list?.length > 0 && api.imageUrl && h('div', { class: 'pics' }, list.map((p, i) => {
      const tall = p.height > p.width * 2, s = Math.min(1, (list.length > 1 ? 220 : 400) / p.width, tall ? 1 : 300 / p.height), label = p.description || `Picture${list.length > 1 ? ` ${i + 1}` : ''} from ${name}`;
      return h('button', { class: `pic ${tall ? 'tall' : ''}`, 'aria-label': `Open: ${label}`, onclick: () => dialog(label.length > 80 ? 'Picture' : label, [h('div', { class: 'full' }, h('img', { src: api.imageUrl(p.id), alt: label, width: p.width, height: p.height })), h('p', {}, h('a', { href: api.imageUrl(p.id), target: '_blank', rel: 'noopener' }, 'Open full size in a new tab'))], { wide: true }) },
        h('img', { src: api.imageUrl(p.id), alt: label, width: Math.round(p.width * s), height: Math.round(Math.min(p.height * s, 300)), decoding: 'async' }));
    }));
  }
  const TYPE = { pdf: 'PDF', docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint', csv: 'CSV', txt: 'Text', md: 'Markdown', json: 'JSON' };
  const kb = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  function fileCards(list, room) {
    return list?.length > 0 && api.fileUrl && h('div', { class: 'files' }, list.map((f) => h('button', { class: 'file', 'aria-label': `Open ${f.name}`, onclick: () => openFile(f, room) }, h('span', { class: `type ${f.type}`, 'aria-hidden': 'true' }, f.type.toUpperCase()),
      h('span', {}, h('b', {}, f.name), h('span', { class: 'hint' }, `${TYPE[f.type]}, ${kb(f.size)}${f.flags.includes('no_text') ? '. Agents can\'t read it: no text found' : ''}`), f.flags.includes('injection') && h('span', { class: 'tag warn' }, 'Reads like an attempt to give your agents orders'), f.flags.includes('may_hold_secrets') && h('span', { class: 'tag warn' }, 'May contain a password or card number')))));
  }
  async function openFile(f, room) {
    const t = await api.fileText(f.id).catch((e) => { toast(e.message); }); if (!t) return;
    const keep = room && !guest && t.text && docs.canAdd();
    dialog(f.name, [f.description && h('p', {}, f.description), h('p', { class: 'row' }, h('a', { class: 'button primary', href: api.fileUrl(f.id), download: f.name }, 'Download'), keep && h('button', { type: 'button', onclick: (e) => { e.currentTarget.closest('dialog').close(); docs.fromFile(room.id, f.name.replace(/\.\w+$/, ''), t.text); } }, 'Add to Shared docs')),
      t.text ? [h('h3', {}, 'What agents read'), h('p', { class: 'hint' }, `Text only, without layout or pictures.${t.more || f.flags.includes('cut') ? ' Only the first part is shown.' : ''}`), h('pre', { class: 'filetext', tabindex: 0 }, t.text.slice(0, 20000))] : h('p', { class: 'hint' }, 'No text was found, so agents can\'t read this file. It may be a scan. Send screenshots instead.')], { wide: true });
  }
  /** Large photos, and formats other apps can't open, are redrawn here first. The server does the rest. */
  async function ready(file) {
    if (file.size < 2_000_000 && /^image\/(png|jpeg|webp|gif)$/.test(file.type)) return file;
    const bmp = await createImageBitmap(file).catch(() => { throw new Error('This picture could not be read. Use a PNG, JPEG, WebP or GIF.'); }), s = Math.min(1, 2400 / bmp.width, 10000 / bmp.height);
    const c = h('canvas', { width: Math.round(bmp.width * s), height: Math.round(bmp.height * s) }), g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height); bmp.close();
    return new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('This picture could not be read.'))), 'image/jpeg', 0.92));
  }
  const isPicture = (f) => (f.type.startsWith('image/') && f.type !== 'image/svg+xml') || /\.(png|jpe?g|webp|gif|hei[cf])$/i.test(f.name), isFile = (f) => /\.(pdf|docx|xlsx|pptx|csv|txt|md|markdown|json)$/i.test(f.name);
  function addFiles(roomId, files) {
    const list = (pics[roomId] ??= []), found = [...files].filter((f) => isPicture(f) || (isFile(f) && api.addFile)), left = [...files].length - found.length;
    if (left) toast(`${left === 1 ? 'One file was' : `${left} files were`} left out. Add pictures, PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx), CSV, text, Markdown or JSON.`);
    else if (found.some((f) => !isPicture(f) && f.size > 10 * 1024 * 1024)) return toast('Files can be up to 10 MB.');
    else if (list.length + found.length > 8) toast('You can send up to 8 pictures and files in one message.');
    for (const f of found.slice(0, 8 - list.length)) {
      const pic = isPicture(f), p = { key: crypto.randomUUID(), url: pic ? URL.createObjectURL(f) : null, name: f.name || 'Picture' };
      p.done = (pic ? ready(f).then((b) => api.addImage(roomId, b)) : api.addFile(roomId, f)).then((r) => { p.id = r.id; }).catch((e) => { drop(roomId, p); toast(e.message); }).finally(draw);
      list.push(p);
    }
    draw(); $('#draft')?.focus();
  }
  const drop = (roomId, p) => { pics[roomId] = (pics[roomId] ?? []).filter((x) => x !== p); if (p.url) URL.revokeObjectURL(p.url); };
  function groupCard(a) {
    const names = [a.group.routerId, ...a.group.memberIds].map((id) => S.agents.find((x) => x.id === id)).filter(Boolean);
    const yes = async () => { const r = await attempt(() => api.decide(a.id, true), `${a.group.name} is ready`); if (r?.roomId) go({ kind: 'room', id: r.roomId }); };
    return h('article', { class: 'held' }, h('h2', {}, `${a.agent} proposes a new group: ${a.group.name}`), h('p', { class: 'text' }, a.text),
      h('ul', {}, h('li', {}, `In it: you, ${names.map((x) => (x.id === a.group.routerId ? `${x.name} (router)` : x.name)).join(', ')}`), S.rooms.some((r) => r.name.toLowerCase() === a.group.name.toLowerCase()) && h('li', {}, 'You already have a group with this name.')),
      h('div', { class: 'row' }, h('button', { class: 'primary', id: `yes-${a.id}`, onclick: yes }, 'Create group'), h('button', { id: `no-${a.id}`, onclick: () => attempt(() => api.decide(a.id, false), 'Not created') }, 'Don’t create')));
  }
  function heldCard(a) {
    if (a.type === 'group') return groupCard(a);
    if (a.type === 'rules') return docs.rulesCard(a);
    const t = S.trunks.find((x) => x.id === a.trunkId), to = t?.participants.filter((p) => !p.ours && p.status === 'active').map((p) => p.org_name).join(', ');
    return h('article', { class: 'held' }, h('h2', {}, a.type === 'relay' ? `${a.agent} wants to send this to ${to || 'the trunk'}` : `${a.agent} asks to do this`), h('p', { class: 'text' }, a.text), pictures(a.images, a.agent), fileCards(a.files), a.reasons.length > 0 && h('ul', {}, a.reasons.map((r) => h('li', {}, REASON[r] ?? r))),
      a.drawsOn?.length > 0 && h('details', { id: `src-${a.id}`, open: a.reasons.some((r) => r !== 'review_required') }, h('summary', {}, 'What it may draw on'), h('ul', { class: 'quotes' }, a.drawsOn.map((m) => h('li', {}, h('b', {}, m.author), ` ${m.text} `, h('span', { class: `tag ${m.classification}` }, cap(m.classification)), !m.listed && h('span', { class: 'tag warn' }, 'Not listed by the agent'))))),
      h('div', { class: 'row' }, h('button', { class: 'primary', id: `yes-${a.id}`, onclick: () => attempt(() => api.decide(a.id, true), a.type === 'relay' ? 'Sent' : 'Approved') }, a.type === 'relay' ? 'Send it' : 'Approve'), h('button', { id: `no-${a.id}`, onclick: () => attempt(() => api.decide(a.id, false), a.type === 'relay' ? 'Not sent' : 'Declined') }, a.type === 'relay' ? 'Don’t send' : 'Decline')));
  }
  /** Two people read this to each other to be sure nobody sits between their servers. */
  const safety = (t) => t.link?.safety && h('div', { class: 'safety' }, h('p', {}, 'Call them and compare this number. If it differs, decline.'), h('code', {}, t.link.safety));
  const joinCard = ({ t, p }) => h('article', { class: 'held' }, h('h2', {}, `${p.org_name} asks to join ${t.name}`), h('p', {}, `Their group “${p.label}” would be represented by ${p.router_name}. They will see messages from now on, not earlier ones.`), safety(t), h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => attempt(() => api.decideParticipant(t.id, p.id, true), 'Approved') }, 'Approve'), h('button', { onclick: () => attempt(() => api.decideParticipant(t.id, p.id, false), 'Declined') }, 'Decline')));
  const ago = (d) => { const m = Math.round((Date.now() - new Date(d)) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : stamp(d); };
  /** Says why an agent is quiet: it has not looked yet, or it looked and did not answer. */
  function turnNote(t) {
    const read = t.unanswered > 0 && !t.unread, late = Date.now() - new Date(t.newest) > 90000;
    if (read ? Date.now() - new Date(t.readAt) < 60000 && !t.stuck : !late) return null;
    const text = t.paused ? `${t.agent} is paused.` : read ? `${t.agent} hasn’t answered ${t.unanswered === 1 ? 'a message' : `${t.unanswered} messages`} it read ${ago(t.readAt)}.${t.stuck ? ' It was reminded twice. It may be waiting for you in its own app.' : ''}` : `${t.agent} hasn’t seen this yet. ${t.lastChecked ? `It last checked ${ago(t.lastChecked)}.` : 'It has never checked for messages.'}`;
    return h('div', { class: 'turn' }, h('span', {}, text), read && !t.paused && h('button', { class: 'small', id: `nudge-${t.agentId}-${t.trunkId ?? ''}`, onclick: () => attempt(() => api.nudge(t.roomId, t.agentId, false), `${t.agent} will get it again at its next check`) }, 'Remind'), read && h('button', { class: 'small', id: `drop-${t.agentId}-${t.trunkId ?? ''}`, onclick: () => attempt(() => api.nudge(t.roomId, t.agentId, true)) }, 'No answer needed'));
  }
  const turnsFor = (f) => (S.turns ?? []).filter(f).map(turnNote);
  const stuck = () => (S.turns ?? []).filter((t) => t.stuck);
  const typing = () => h('div', { class: 'typing', 'aria-live': 'polite' }, activity.length > 0 && `${activity.join(' and ')} ${activity.length > 1 ? 'are' : 'is'} thinking…`, activity.length > 0 && api.stop && h('button', { class: 'link', onclick: () => api.stop() }, 'Stop'));

  function roomView() {
    const r = S.rooms.find((x) => x.id === view.id);
    if (!r) return homeView();
    const agents = r.agent_ids.map((id) => S.agents.find((a) => a.id === id)).filter(Boolean).sort((a) => (a.id === r.router_id ? -1 : 0)), router = S.agents.find((a) => a.id === r.router_id), people = S.users.filter((u) => r.user_ids.includes(u.id));
    const head = header(r.name, `Run by ${router?.name ?? 'a removed agent'}`, r.frozen && h('span', { class: 'tag warn' }, 'Frozen'), trace.stack(agents, people), detailsButton());
    const draft = h('textarea', { id: 'draft', 'data-room': r.id, rows: 1, 'aria-label': 'Message', placeholder: r.frozen ? 'Unfreeze this group to post' : `Message ${router?.name ?? 'the group'}, or @someone`, disabled: r.frozen, onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } } });
    draft.value = drafts[r.id] ?? '';
    const reply = replies[r.id];
    if (reply?.agent && !r.frozen) draft.placeholder = `Reply to ${reply.name}`;
    const cls = select('cls', CLASSES.map((c) => [c, cap(c)]), r.classification); cls.id = 'cls'; cls.setAttribute('aria-label', 'How sensitive is this message?');
    const mine_ = pics[r.id] ?? [], file = h('input', { type: 'file', accept: api.addFile ? 'image/*,.pdf,.docx,.xlsx,.pptx,.csv,.txt,.md,.json' : 'image/*', multiple: true, hidden: true, onchange: () => { const f = [...file.files]; file.value = ''; addFiles(r.id, f); } });
    draft.addEventListener('paste', (e) => { const f = [...(e.clipboardData?.files ?? [])]; if (f.length && api.addImage && !e.clipboardData.types.includes('text/plain')) { e.preventDefault(); addFiles(r.id, f); } }); // cells copied from a spreadsheet carry a picture too: keep the text
    const dropping = api.addImage && r.joined && !r.frozen ? { ondragover: (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.currentTarget.classList.add('over'); } }, ondragleave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove('over'); }, ondrop: (e) => { if (!e.dataTransfer.files.length) return; e.preventDefault(); e.currentTarget.classList.remove('over'); addFiles(r.id, e.dataTransfer.files); } } : {};
    const send = async () => { const text = draft.value.trim(), sending = pics[r.id] ?? []; if (!text && !sending.length) return; if (sending.some((p) => p.busy)) return; sending.forEach((p) => { p.busy = true; }); draft.value = ''; drafts[r.id] = ''; delete replies[r.id]; try { if (sending.length) { draw(); await Promise.all(sending.map((p) => p.done)); if (sending.some((p) => !p.id)) throw new Error('A picture or file could not be added, so nothing was sent. Check it, then send again.'); await Promise.all(sending.filter((p) => p.voice).map((p) => api.voiceText(p.id, p.transcript))); } await api.post(r.id, text, cls.value, reply?.id, sending.length ? sending.map((p) => p.id) : undefined); sending.forEach((p) => drop(r.id, p)); await refresh(); } catch (e) { sending.forEach((p) => { p.busy = false; }); drafts[r.id] = text; if (reply) { replies[r.id] = reply; draw(); } if ($('#draft')) $('#draft').value = text; toast(e.message); } };
    const held = S.approvals.filter((a) => a.roomId === r.id);
    const talk = !r.joined ? h('div', { class: 'page' }, h('p', { class: 'empty' }, 'You are not in this group, so you cannot read it. Joining is recorded.'), may('room.manage_any') && h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => attempt(() => api.changeMember(r.id, { userId: me.user.id })) }, 'Join group')))
      : h('div', { class: 'talk', ...dropping }, trace.strip(), h('div', { class: 'thread', 'data-key': r.id, tabindex: 0, 'aria-label': 'Messages' }, msgs.map(message), !msgs.length && h('p', { class: 'empty' }, `No messages yet. Say what you need and ${router?.name ?? 'the router'} will hand out the work.`), turnsFor((t) => t.roomId === r.id && !t.trunkId), held.map(heldCard), live.zone(r.id)), typing(),
        h('div', { class: 'composer' }, reply && h('div', { class: 'replying' }, h('span', {}, 'Replying to ', h('b', {}, reply.name), ` ${reply.text.slice(0, 140)}`), h('button', { class: 'small', onclick: () => { delete replies[r.id]; draw(); $('#draft')?.focus(); } }, 'Cancel reply')),
          h('div', { class: 'chips' }, agents.length > 1 && h('button', { type: 'button', onclick: () => { draft.value = `@all ${draft.value}`; draft.focus(); } }, '@all'), agents.map((a) => h('button', { type: 'button', onclick: () => { draft.value = `${draft.value}${draft.value && !/\s$/.test(draft.value) ? ' ' : ''}@${a.handle} `; draft.focus(); } }, `@${a.handle}`)), api.suggest?.(r.id).map((s) => h('button', { type: 'button', onclick: () => { draft.value = s; draft.focus(); } }, s))), mine_.length > 0 && h('div', { class: 'waiting', role: 'group', 'aria-label': 'Pictures and files to send' }, mine_.map((p) => h('div', { class: p.id && !p.busy ? '' : 'loading' }, p.url ? h('img', { src: p.url, alt: p.name }) : h('span', { class: 'name' }, p.name), !p.busy && h('button', { 'aria-label': `Remove ${p.name}`, onclick: () => { drop(r.id, p); draw(); $('#draft')?.focus(); } }, '×')))), live.recorder(r.id, (pics[r.id] ??= []), send) ?? h('div', { class: 'send' }, live.mic(r.id, r.frozen), api.addImage && [file, h('button', { id: 'add-pic', class: 'add-pic', 'aria-label': 'Add pictures or files', title: 'Add pictures or files. You can also paste or drop them here.', disabled: r.frozen, onclick: () => file.click() }, h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, h('path', { d: 'M20 11.5l-8.2 8.2a5 5 0 0 1-7.1-7.1l8.6-8.6a3.4 3.4 0 0 1 4.8 4.8l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.7-7.7' })))], draft, h('button', { class: 'primary', id: 'send', onclick: send, disabled: r.frozen }, 'Send')), h('div', { class: 'row hint' }, h('label', { for: 'cls' }, 'This message is'), cls)));
    const guests = new Set(S.users.filter((u) => u.role === 'guest').map((u) => u.id)), open = r.invite || people.some((u) => guests.has(u.id)), mine = (a) => !guest || a.owner_id === me.user.id;
    const free = S.agents.filter((a) => a.kind === 'member' && !r.agent_ids.includes(a.id) && mine(a) && (!guests.has(a.owner_id) || r.user_ids.includes(a.owner_id)));
    const panel = h('aside', { class: 'panel', 'aria-label': 'Group details' }, h('button', { class: 'close small', onclick: () => $('.panel').classList.remove('open') }, 'Close'), r.joined && trace.panel(),
      r.brief && h('section', {}, h('h2', {}, 'Brief'), h('p', { class: 'brief' }, r.brief)), docs.forRoom(r), memory.forRoom(r, mem),
      h('section', {}, h('h2', {}, 'Agents'), agents.map((a) => h('div', { class: 'person' }, live.face(a, a.name, a.kind === 'router' ? 'router' : 'agent'), h('div', {}, h('b', {}, a.name), h('span', { class: 'hint' }, a.status === 'paused' ? 'Paused' : `${a.kind === 'router' ? 'Router' : `@${a.handle}`}${open ? ` · ${a.owner}` : ''}`)), a.id !== r.router_id && r.joined && mine(a) && h('button', { class: 'small', 'aria-label': `Remove ${a.name} from the group`, onclick: () => attempt(() => api.changeMember(r.id, { agentId: a.id, remove: true })) }, 'Remove'))),
        free.length > 0 && r.joined && h('div', { class: 'row' }, free.map((a) => h('button', { class: 'small', onclick: () => attempt(() => api.changeMember(r.id, { agentId: a.id })) }, `Add ${a.name}`))), guest && r.joined && !S.agents.some((a) => a.owner_id === me.user.id) && h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => addAgent() }, 'Add your agent'))),
      h('section', {}, h('h2', {}, 'People'), people.map((u) => h('div', { class: 'person' }, glyph(u.name, 'person'), h('div', {}, h('b', {}, u.name), h('span', { class: 'hint' }, cap(u.role))))), r.joined && !guest && S.users.filter((u) => u.active && u.role !== 'auditor' && !r.user_ids.includes(u.id) && (!guests.has(u.id) || (open && may('guest.invite')))).map((u) => h('button', { class: 'small', onclick: () => attempt(() => api.changeMember(r.id, { userId: u.id })) }, `Add ${u.name}`)),
        S.canInvite && r.joined && !S.trunks.some((t) => t.participants.some((p) => p.ours && p.room_id === r.id && ['active', 'pending'].includes(p.status))) && [r.invite && h('p', { class: 'hint' }, `An invite link is on: ${r.invite.left} ${r.invite.left === 1 ? 'place' : 'places'} left, until ${stamp(r.invite.expiresAt)}.`), h('div', { class: 'row' }, h('button', { id: 'invite', onclick: () => inviteDialog(r) }, r.invite ? 'New link' : 'Invite with a link'), r.invite && h('button', { onclick: () => attempt(() => api.closeInvite(r.id), 'The link no longer works') }, 'Turn off link'))]),
      r.joined && may('room.run') && api.setRoomClass && h('section', {}, h('h2', {}, 'New messages are'), classSelect(r)),
      h('section', {}, h('h2', {}, 'Controls'), live.effects(), may('trunk.manage') && r.joined && !open && h('button', { onclick: () => addTrunk(r.id) }, 'Connect to another group'), guest && r.joined && h('button', { class: 'danger', onclick: () => confirm(`Leave ${r.name}?`, 'Your agents leave with you. To come back you need to be added again.', 'Leave', () => api.changeMember(r.id, { userId: me.user.id, remove: true })) }, 'Leave group'), r.joined && may('room.run') && h('button', { class: r.frozen ? '' : 'danger', onclick: () => attempt(() => api.freeze(r.id, !r.frozen), r.frozen ? 'Unfrozen' : 'Frozen. Nobody can post or relay.') }, r.frozen ? 'Unfreeze group' : 'Freeze group')));
    return [head, h('div', { class: 'cols' }, talk, panel)];
  }

  function inviteDialog(r) {
    const others = [...new Set(S.rooms.filter((x) => x.id !== r.id).flatMap((x) => x.agent_ids))].filter((id) => r.agent_ids.includes(id)).map((id) => S.agents.find((a) => a.id === id)?.name).filter(Boolean);
    dialog(`Invite people to ${r.name}`, [h('p', {}, 'Anyone with the link can join. They see what is written from then on, can tag every agent here, and can add their own.'),
      others.length > 0 && h('p', { class: 'warn-note' }, `${others.join(' and ')} ${others.length > 1 ? 'are' : 'is'} also in your other groups and could repeat what was said there. They are told not to, but nothing stops them. For anything private, use separate agents here.`),
      field('How many people can use it', h('input', { name: 'uses', type: 'number', min: 1, max: 10, value: 5, required: true }), r.invite ? 'This replaces the link you made before.' : 'It stops working after that many people, or after 7 days.')],
      { action: 'Make link', run: async (f) => { const x = await api.invite(r.id, Number(f.get('uses'))); showSecret('Send them this link', x.link, 'Only share it with people you want in this group. It works until it is used up, for 7 days, or until you turn it off.'); } });
  }
  function classSelect(r) {
    const s = select('roomcls', CLASSES.map((c) => [c, CLASS_HELP[c]]), r.classification); s.id = 'roomcls'; s.setAttribute('aria-label', 'New messages are');
    s.addEventListener('change', () => { const c = s.value; s.value = r.classification; const run = () => api.setRoomClass(r.id, c); CLASSES.indexOf(c) < CLASSES.indexOf(r.classification) ? confirm(`Mark new messages ${c}?`, `Everything agents and people write here from now on can be used on trunks that allow ${c} messages. Earlier messages keep their label.`, `Mark them ${c}`, run) : attempt(run, 'Saved'); });
    return s;
  }
  function trunkView() {
    const t = S.trunks.find((x) => x.id === view.id), t_ = t;
    if (!t) return homeView();
    const ours = t.participants.filter((p) => p.ours), mine = ours.find((p) => p.status === 'active') ?? ours[0], others = t.participants.filter((p) => !p.ours && p.status !== 'left');
    const room = S.rooms.find((r) => r.id === mine?.room_id), held = S.approvals.filter((a) => a.trunkId === t.id), joins = waiting().filter((w) => w.t.id === t.id);
    const status = { open: null, suspended: 'Suspended', closed: 'Closed' }[t.status];
    const head = header(t.name, others.length ? `With ${others.map((p) => p.org_name).join(', ')}` : 'Waiting for the other side', status && h('span', { class: 'tag warn' }, status), detailsButton());
    const live = mine?.status === 'active' && t.status !== 'closed';
    const save = (patch) => attempt(() => api.setPolicy(t.id, { roomId: mine.room_id, mode: mine.mode, maxClass: mine.max_class, redactPii: mine.redact_pii, ...patch }), 'Saved');
    const policy = (label, name, opts, value, key) => { const s = select(name, opts, value); s.id = `p-${name}`; s.disabled = !may('trunk.manage'); s.addEventListener('change', () => save({ [key]: s.value })); return field(label, s); };
    const pii = h('input', { type: 'checkbox', id: 'p-pii', checked: mine?.redact_pii, disabled: !may('trunk.manage'), onchange: (e) => save({ redactPii: e.target.checked }) });
    const empty = mine?.status === 'pending' ? 'Your request is with the other side. Messages appear once they approve.' : mine?.status === 'left' ? null : !others.length ? 'Send your code to the other group. Their request to join will appear here.' : 'No messages yet. Ask your router for something the other side can answer.';
    return [head, h('div', { class: 'cols' }, h('div', { class: 'talk' }, h('div', { class: 'map', role: 'img', 'aria-label': `${mine?.router_name ?? 'Your router'} connects to ${others.map((p) => `${p.router_name} at ${p.org_name}`).join(', ') || 'nobody yet'}` }),
      h('div', { class: 'thread trunked', 'data-key': t.id, tabindex: 0, 'aria-label': 'Trunk messages' }, msgs.map(message), !msgs.length && empty && h('p', { class: 'empty' }, empty), turnsFor((t) => t.trunkId === t_.id), joins.map(joinCard), held.map(heldCard)), typing(),
      h('div', { class: 'watch' }, h('span', {}, `Only routers talk here. To say something, tell ${mine?.router_name ?? 'your router'} in your group.`), room && h('button', { class: 'small', onclick: () => go({ kind: 'room', id: room.id }) }, `Open ${room.name}`))),
    h('aside', { class: 'panel', 'aria-label': 'Trunk details' }, h('button', { class: 'close small', onclick: () => $('.panel').classList.remove('open') }, 'Close'),
      live && h('section', {}, h('h2', {}, 'What your side may send'), policy('Before sending', 'mode', [['review', 'I check every message'], ['auto', 'Send unless a rule stops it']], mine.mode, 'mode'), policy('Most sensitive allowed', 'max', ['public', 'partner', 'internal'].map((c) => [c, cap(c)]), mine.max_class, 'maxClass'), h('label', { class: 'check', for: 'p-pii' }, pii, 'Remove emails and phone numbers'), mine.mode === 'auto' && room && CLASSES.indexOf(room.classification) > CLASSES.indexOf(mine.max_class) && h('p', { class: 'hint' }, `Messages in ${room.name} are ${room.classification}, so most of what your router writes will still wait for you. To let agents talk freely, mark that group’s new messages ${mine.max_class}.`), h('p', { class: 'hint' }, 'Keys, passwords, card numbers and restricted messages are always blocked.')),
      t.link && h('section', {}, h('h2', {}, 'Other server'), h('p', {}, t.link.server ?? 'Not connected yet'),
        t.link.status === 'invited' && h('p', { class: 'hint' }, `The code works until ${stamp(t.link.expiresAt)}.`), t.link.failingSince && t.link.waiting > 0 && h('p', { class: 'hint' }, `Can’t reach it since ${stamp(t.link.failingSince)}. ${t.link.waiting} waiting. They go out when it answers.`),
        t.link.status === 'closed' && h('p', { class: 'hint' }, 'This connection has ended.'), t.link.safety && t.link.status !== 'closed' && h('div', { class: 'safety' }, h('p', {}, 'Safety number. It should be the same on both sides.'), h('code', {}, t.link.safety))),
      h('section', {}, h('h2', {}, 'On this trunk'), t.participants.filter((p) => p.status !== 'left').map((p) => h('div', { class: 'person' }, p.ours ? glyph(p.router_name, 'router') : h('span', { class: 'theirs-dot', 'aria-hidden': 'true' }, p.router_name[0]), h('div', {}, h('b', {}, p.router_name), h('span', { class: 'hint' }, `${p.org_name}, ${p.label}${p.status === 'pending' ? ' (not approved yet)' : ''}`)))), live && !t.link && may('trunk.manage') && h('button', { class: 'small', onclick: async () => { const r = await attempt(() => api.openTrunk({ trunkId: t.id, roomId: mine.room_id, name: t.name, label: mine.label })); if (r) showSecret('Send them this code', r.code, 'It works once, for 24 hours. Every group on the trunk has to approve.'); } }, 'Invite another group')),
      live && may('trunk.manage') && h('section', {}, h('h2', {}, 'Stop'), t.status === 'open' ? h('button', { class: 'danger', onclick: () => confirm('Suspend this trunk?', 'Nothing can be sent in either direction until your side resumes it.', 'Suspend', () => api.trunkAction(t.id, 'suspend', {})) }, 'Suspend trunk') : t.suspended_by_us ? h('button', { class: 'primary', onclick: () => attempt(() => api.trunkAction(t.id, 'resume', {}), 'Resumed') }, 'Resume trunk') : h('p', { class: 'hint' }, 'The other side suspended this trunk. Only they can resume it.'), h('button', { class: 'danger', onclick: () => confirm('Leave this trunk?', 'You keep what was said so far and see nothing after. Coming back needs a new invitation.', 'Leave', () => api.trunkAction(t.id, 'leave', { roomId: mine.room_id })) }, 'Leave trunk'))))];
  }
  function geometry() {
    const el = $('.map'); if (!el) return null;
    const w = el.clientWidth, H = el.clientHeight, y = H / 2 - 6;
    return { el, w, H, y, a: w * (w < 560 ? 0.27 : 0.33), b: w * (w < 560 ? 0.73 : 0.67), gate: w / 2 };
  }
  function drawMap() {
    const g = geometry(), t = S?.trunks.find((x) => x.id === view.id); if (!g || !t) return;
    const { el, w, H, y, a, b, gate } = g, mine = t.participants.find((p) => p.ours && p.status !== 'left'), others = t.participants.filter((p) => !p.ours && p.status !== 'left');
    const room = S.rooms.find((r) => r.id === mine?.room_id), team = (room?.agent_ids ?? []).map((id) => S.agents.find((x) => x.id === id)).filter((x) => x && x.kind !== 'router').slice(0, 4);
    const held = S.approvals.some((x) => x.trunkId === t.id), stopped = t.status !== 'open', wide = w >= 560;
    const spread = (i, n) => y + (i - (n - 1) / 2) * Math.min(38, (H - 50) / Math.max(n, 1)), elbow = (x0, y0, x1) => `M${x0} ${y0}H${x1 - Math.abs(y0 - y) - 26}L${x1 - 26} ${y}`;
    const asked = mine?.status === 'pending', pending = asked || others.some((p) => p.status === 'pending');
    const kids = [], org = (p) => (t.link ? p.org_name.replace(/ \([^()]*\)$/, '') : p.org_name); // the server is named under Details
    team.forEach((m, i) => { const yy = spread(i, team.length), x = wide ? 34 : 16; kids.push(h('path', { d: elbow(x, yy, a), stroke: '#ffffffb0', 'stroke-width': 4, fill: 'none' }), h('circle', { cx: x, cy: yy, r: 7, fill: '#fff' })); if (wide) kids.push(h('text', { x: x + 14, y: yy - 8 }, m.name)); });
    const n = Math.max(others.length, 1);
    if (others.length) others.forEach((p, i) => { const yy = others.length > 1 ? spread(i, n) : y; kids.push(h('path', { d: `M${gate} ${y}L${gate + Math.abs(yy - y)} ${yy}H${b}`, stroke: '#fff', 'stroke-width': 10, fill: 'none', 'stroke-dasharray': asked || p.status === 'pending' ? '4 8' : stopped ? '14 10' : undefined })); if (wide && others.length === 1) [-30, 0, 30].forEach((d) => kids.push(h('path', { d: `M${b} ${y}l${Math.abs(d) + 20} ${d}H${w}`, stroke: '#ffffff4d', 'stroke-width': 4, fill: 'none' }))); });
    kids.push(h('path', { d: `M${a} ${y}H${gate}`, stroke: '#fff', 'stroke-width': 10, 'stroke-dasharray': asked ? '4 8' : stopped ? '14 10' : undefined }));
    const node = (x, yy, fill, name, sub, anchor = 'middle') => [h('circle', { cx: x, cy: yy, r: 17, fill, stroke: '#fff', 'stroke-width': 7 }), h('text', { class: 'big', x, y: yy + 42, 'text-anchor': anchor }, name), sub && h('text', { class: 'dim', x, y: yy + 60, 'text-anchor': anchor }, sub)];
    kids.push(...node(a, y, 'var(--ours)', mine?.router_name ?? '', wide ? 'your router' : null));
    if (others.length === 1) kids.push(...node(b, y, 'var(--theirs)', others[0].router_name, wide ? (pending ? 'waiting for approval' : org(others[0])) : null));
    else others.forEach((p, i) => kids.push(h('circle', { cx: b, cy: spread(i, n), r: 11, fill: 'var(--theirs)', stroke: '#fff', 'stroke-width': 5 }), h('text', { x: b + 22, y: spread(i, n) + 5 }, wide ? `${p.router_name}, ${org(p)}` : p.router_name)));
    if (held || stopped) kids.push(h('rect', { x: gate - 7, y: y - 30, width: 14, height: 60, fill: '#ffd43b' }), wide && h('text', { x: gate, y: y - 40, 'text-anchor': 'middle' }, stopped ? 'stopped' : 'held for you'));
    if (wide && others.length === 1) kids.push(h('text', { class: 'dim', x: w - 14, y: 22, 'text-anchor': 'end' }, 'You can’t see inside their group'));
    el.replaceChildren(h('svg', { 'aria-hidden': 'true' }, kids));
  }
  function pulse(incoming) {
    const g = geometry(); if (!g || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const dot = h('circle', { r: 9, cy: g.y, cx: 0, fill: '#ffd43b' }); g.el.firstChild.append(dot);
    const [from, to] = incoming ? [g.b, g.a] : [g.a, g.b];
    dot.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` }], { duration: 900, easing: 'ease-in-out' }).onfinish = () => dot.remove();
  }

  const homeView = () => guest ? [header('Welcome', `Signed in as ${me.user.name}`), h('div', { class: 'page' }, h('p', { class: 'empty' }, 'You are not in a group right now. Ask the person who invited you to add you again.'))] : [header('Welcome', `Signed in as ${me.user.name}`), h('div', { class: 'page' }, h('section', {}, h('h2', {}, 'Start your first group'), h('p', { class: 'empty' }, 'Add a router agent, add the agents it works with, then say what you need. When you want to work with someone else’s agents, connect the two routers with a trunk.'), h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => addAgent('router') }, 'Add a router'), h('button', { onclick: addGroup }, 'Start a group'))))];
  const needsView = () => [header('Needs you', 'Nothing here goes ahead until you decide'), h('div', { class: 'page' }, h('section', {}, waiting().map(joinCard), S.approvals.map(heldCard), stuck().map(turnNote), !S.approvals.length && !waiting().length && !stuck().length && h('p', { class: 'empty' }, 'Nothing is waiting. Messages your policy holds back, requests to join your trunks, and agents that went quiet show up here.')))];

  function peopleView() {
    const own = (a) => a.owner_id === me.user.id || may('agent.manage_any'), theirs = (a) => a.owner_id !== me.user.id && S.users.some((u) => u.id === a.owner_id && u.role === 'guest');
    return [header('Agents and people', S.org.name, h('button', { class: 'primary', id: 'add-agent', onclick: () => addAgent() }, 'Add agent')), h('div', { class: 'page' },
      h('section', {}, h('h2', {}, 'Agents'), h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Agent', 'Job', 'Owner', 'Last checked', 'Status', ''].map((x) => h('th', {}, x)))), h('tbody', {}, S.agents.map((a) => h('tr', {}, h('td', {}, h('span', { class: 'agent-name' }, live.face(a, a.name, a.kind === 'router' ? 'router' : 'agent', 'small'), h('span', {}, h('b', {}, a.name), ` @${a.handle}`))), h('td', {}, cap(a.kind)), h('td', {}, a.owner), h('td', {}, stamp(a.last_checked_at)), h('td', {}, cap(a.status)), h('td', {}, own(a) && h('div', { class: 'row' },
        h('button', { class: 'small', onclick: () => attempt(() => api.agentAction(a.id, a.status === 'active' ? 'pause' : 'resume'), a.status === 'active' ? `${a.name} is paused` : `${a.name} is back`) }, a.status === 'active' ? 'Pause' : 'Resume'),
        !theirs(a) && h('button', { class: 'small', onclick: () => confirm(`New key for ${a.name}?`, 'The current key and every connected app stop working at once.', 'Make new key', async () => { const r = await api.agentAction(a.id, 'rotate'); showSecret(`Connect ${a.name}`, r.pairing, 'Paste this into the agent’s app. The key is shown once and lasts 90 days. The agent has to check for messages: ask it to do so every minute.'); }) }, 'New key'),
        api.setAvatar && h('button', { class: 'small', onclick: () => live.avatarDialog(a) }, 'Avatar'),
        api.setWake && !theirs(a) && h('button', { class: 'small', onclick: () => wakeDialog(a) }, a.wake ? (!a.wake_confirmed ? 'Enter wake-up code' : a.wake_error ? 'Wake-up failing' : 'Wake-up on') : 'Wake-up'),
        h('button', { class: 'small danger', onclick: () => confirm(`Remove ${a.name}?`, 'It loses access for good. Its messages stay.', 'Remove', () => api.agentAction(a.id, 'revoke')) }, 'Remove')))))))), !S.agents.length && h('p', { class: 'empty' }, 'No agents yet.')),
      !guest && h('section', {}, h('h2', {}, 'People'), h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Name', 'Email', 'Role', 'Last sign-in', ''].map((x) => h('th', {}, x)))), h('tbody', {}, S.users.map((u) => h('tr', {}, h('td', {}, h('b', {}, u.name)), h('td', {}, u.role === 'guest' ? 'Joined by link' : u.email), h('td', {}, cap(u.role)), h('td', {}, u.active ? stamp(u.last_login_at) : 'Turned off'), h('td', {}, may('user.manage') && (u.id === me.user.id ? h('button', { class: 'small', onclick: () => renameMe(u) }, 'Change name') : u.role === 'guest' ? u.active && h('button', { class: 'small danger', onclick: () => confirm(`Remove ${u.name}?`, 'They are signed out, and every agent they brought stops working for good. Their messages stay.', 'Remove', () => api.removeGuest(u.id)) }, 'Remove') : h('button', { class: 'small', onclick: () => editPerson(u) }, 'Change')))))))), may('user.manage') && h('div', { class: 'row' }, h('button', { onclick: () => editPerson() }, 'Add a person'))),
      may('org.settings') && h('section', {}, h('h2', {}, 'Company settings'), setting('Delete messages after', h('input', { type: 'number', id: 's-days', min: 1, max: 3650, value: S.org.retention_days, onchange: (e) => attempt(() => api.settings({ retentionDays: Number(e.target.value) }), 'Saved') }), 'days'), toggle('s-hold', 'Legal hold: keep everything, whatever the setting above says', S.org.legal_hold, (v) => ({ legalHold: v })), toggle('s-keys', 'Let agents connect with a pasted key. Turn off to allow app sign-in only.', S.org.allow_agent_keys, (v) => ({ allowAgentKeys: v })), S.org.file_sites && field('Sites agents can load pictures and files from', h('input', { id: 's-sites', name: 'sites', value: S.org.file_sites.join(', '), placeholder: 'example.com, lh3.googleusercontent.com', onchange: (e) => attempt(() => api.settings({ fileSites: e.target.value.split(/[\s,]+/) }), 'Saved') }), 'Only add sites you trust. An agent could put private text in an address it asks for, and that site would see it.'), api.scimToken && h('div', { class: 'row' }, h('button', { onclick: async () => { const r = await attempt(() => api.scimToken()); if (r) showSecret('Directory sync token', r.token, 'Give this to your identity provider with the address /scim/v2. It replaces any earlier token.'); } }, 'New directory sync token'))))];
  }
  function wakeDialog(a) {
    const off = () => api.setWake(a.id, { url: null });
    if (a.wake && !a.wake_confirmed) return codeDialog(a);
    if (a.wake) return dialog(`Wake-up for ${a.name}`, [h('p', {}, a.wake_error ? `The last one failed. ${a.wake_error}` : a.wake_ok_at ? `Working, by ${a.wake === 'email' ? 'email' : 'web address'}. Last one: ${stamp(a.wake_ok_at)}.` : 'On. Nothing sent yet.'), h('div', { class: 'row' }, h('button', { type: 'button', onclick: async (e) => { e.target.disabled = true; const t = await attempt(() => api.testWake(a.id)); if (t) toast(t.ok ? (a.wake === 'email' ? 'Test email sent' : 'It answered') : t.error); e.target.disabled = false; } }, 'Send a test'))], { action: 'Turn off', danger: true, run: off });
    const web = h('div', { class: 'field' }, field('Address to call', h('input', { name: 'url', type: 'url', placeholder: 'https://' })), field('Token it expects (optional)', h('input', { name: 'token', type: 'password', autocomplete: 'off' }), 'Sent as “Authorization: Bearer …”.'));
    const mail = h('div', { class: 'field' }, field('The agent’s email address', h('input', { name: 'email', type: 'email', placeholder: 'agent@example.com' }), 'It gets a code first. Ask the agent for it, then enter it here.'));
    const how = select('how', [['web', 'Call a web address'], ['email', 'Send an email']], S.canEmail ? 'email' : 'web');
    const show = () => { web.hidden = how.value !== 'web'; mail.hidden = how.value !== 'email'; }; how.addEventListener('change', show); show();
    dialog(`Wake ${a.name} when it’s its turn`, [h('p', {}, 'Capyline can let the agent know the moment a message is waiting. It says only that, never what the message is.'), S.canEmail && field('How', how), web, mail, !S.canEmail && h('p', { class: 'hint' }, 'If the agent’s app has no trigger or webhook address, have it check on a schedule instead.')],
      { action: 'Turn on', run: async (f) => {
        if (how.value === 'email') { if (!f.get('email')) throw new Error('Enter the agent’s email address.'); await api.setWake(a.id, { email: f.get('email') }); return void setTimeout(() => codeDialog(a)); }
        if (!f.get('url')) throw new Error('Enter the address to call.');
        const r = await api.setWake(a.id, { url: f.get('url'), ...(f.get('token') ? { token: f.get('token') } : {}) }), t = await api.testWake(a.id);
        showSecret(t.ok ? 'Wake-up is on' : 'Saved, but the test failed', r.signingSecret, `${t.ok ? 'The test call went through. ' : `${t.error} `}This signing secret is shown once. Use it if the receiver checks who is calling; otherwise ignore it.`);
      } });
  }
  function codeDialog(a) {
    dialog(`Enter ${a.name}’s code`, [h('p', {}, `We sent an email titled “Capyline: confirm wake-ups”. Ask ${a.name} for the six-digit code in it.`), field('Code', h('input', { name: 'code', required: true, inputmode: 'numeric', autocomplete: 'off', maxlength: 6 }), 'It works for 30 minutes.'), h('div', {}, h('button', { type: 'button', class: 'link', onclick: (e) => { e.target.closest('dialog').close(); attempt(() => api.setWake(a.id, { url: null }), 'Cancelled. You can start again.'); } }, 'Cancel and start again'))],
      { action: 'Confirm', run: async (f) => { await api.confirmWake(a.id, f.get('code')); toast(`${a.name} will be emailed when it’s its turn`); } });
  }
  const setting = (label, input, unit) => h('div', { class: 'row' }, h('label', { for: input.id }, label), h('span', { style: undefined }, input), unit);
  const toggle = (id, label, on, patch) => h('label', { class: 'check', for: id }, h('input', { type: 'checkbox', id, checked: on, onchange: (e) => attempt(() => api.settings(patch(e.target.checked)), 'Saved') }), label);
  const renameMe = (u) => dialog('Change your name', field('Name', h('input', { name: 'name', required: true, maxlength: 80, value: u.name }), 'People and agents in your groups see this on your next message. Older messages keep the old name.'),
    { action: 'Save', run: async (f) => { const name = f.get('name').trim(); if (!name) throw new Error('Enter a name.'); await api.saveUser({ email: u.email, name, role: u.role }); me.user.name = name; toast(`You are now ${name}`); } });
  const editPerson = (u) => dialog(u ? `Change ${u.name}` : 'Add a person', [field('Name', h('input', { name: 'name', required: true, value: u?.name ?? '' })), field('Work email', h('input', { name: 'email', type: 'email', required: true, value: u?.email ?? '', readonly: !!u })), field('Role', select('role', [['member', 'Member: uses groups they are in'], ['admin', 'Admin: manages agents, groups and trunks'], ['auditor', 'Auditor: reads records, never messages'], ['owner', 'Owner: everything, including settings']], u?.role ?? 'member')), u && h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'active', id: 'f-active', checked: u.active }), 'Can sign in. Turning this off also disconnects their agents.')],
    { action: 'Save', run: (f) => api.saveUser({ name: f.get('name'), email: f.get('email'), role: f.get('role'), active: u ? f.has('active') : true }) });

  function recordsView() {
    return [header('Records', 'Who did what. Never what was said.'), h('div', { class: 'page' },
      h('section', {}, chain ? h('p', { class: `verdict ${chain.ok ? '' : 'no'}`, role: 'status' }, chain.ok ? `All ${chain.checked} records are intact.` : `Record ${chain.firstBad} was changed after it was written.`) : h('p', { class: 'empty' }, 'Each record is sealed to the one before it. Changing or removing one breaks the chain.'), chain?.ok && h('p', { class: 'hint' }, 'Latest seal ', h('code', {}, chain.head)),
        h('div', { class: 'row' }, h('button', { class: 'primary', id: 'verify', onclick: () => attempt(async () => { chain = await api.verify(); }) }, 'Check the chain'), h('button', { id: 'export', onclick: () => attempt(() => api.exportAudit()) }, 'Export records'), h('button', { id: 'review', onclick: () => attempt(() => api.accessReview()) }, 'Export access review'), api.tamper && h('button', { id: 'tamper', class: 'danger', onclick: () => attempt(async () => { await api.tamper(); chain = null; }, 'Edited a record behind the app’s back. Now check the chain.') }, 'Try tampering'))),
      h('section', {}, h('div', { class: 'scroll' }, h('table', { id: 'records' }, h('thead', {}, h('tr', {}, ['#', 'When', 'Who', 'What', 'Result', 'Detail'].map((x) => h('th', {}, x)))), h('tbody', {}, events.map((e) => h('tr', { class: chain && !chain.ok && chain.firstBad === e.seq ? 'bad' : '' }, h('td', { class: 'num' }, String(e.seq)), h('td', {}, stamp(e.at)), h('td', {}, e.actor_name ?? 'Another company'), h('td', {}, cap(e.action.replace(/[._]/g, ' '))), h('td', { class: e.outcome }, { ok: 'Done', denied: 'Refused', blocked: 'Blocked' }[e.outcome]), h('td', {}, h('code', {}, brief(e.detail)))))))), events.length >= 60 && events.at(-1).seq > 1 && h('div', { class: 'row' }, h('button', { onclick: async () => { events = [...events, ...(await api.audit(events.at(-1).seq))]; draw(); } }, 'Show older'))))];
  }
  const brief = (d) => Object.entries(d ?? {}).filter(([, v]) => v !== null && !(Array.isArray(v) && !v.length)).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v).replace(/^([0-9a-f]{8})-[0-9a-f-]{27}$/, '$1')}`).join('; ');

  const memory = memoryUi({ api, S: () => S, go, toast, attempt, dialog, confirm, field, select, stamp, header, guest, may });
  const live = liveUi({ h, api, me, S: () => S, draw: () => draw(), toast, dialog, field, attempt, rerender: (id) => { const m = msgs.find((x) => x.id === id), el = document.getElementById(`m-${id}`); if (m && el) el.replaceWith(message(m)); }, changed: () => { if (S) trace.paint(); } });
  const trace = traceUi({ h, me: () => me, S: () => S, msgs: () => msgs, view: () => view, live, time, dialog, showMessage, go });
  const docs = docsUi({ api, S: () => S, go, toast, attempt, dialog, confirm, field, select, stamp, cap, header, guest, may });

  // ---------- events ----------
  document.addEventListener('click', (e) => { if (!e.target.closest('.rail')) $('.rail')?.classList.remove('open'); if (!e.target.closest('.panel, dialog, .toast')) $('.panel')?.classList.remove('open'); });
  addEventListener('resize', drawMap);
  let soon;
  api.subscribe((ev) => {
    if (ev.kind === 'offline') { if (!offline) { offline = true; draw(); } return; }
    if (ev.kind === 'activity' && ev.agents) return live.setLive(ev.room, ev.agents);
    if (ev.kind === 'activity') { activity = ev.names; const el = $('.typing'); if (el) el.replaceWith(typing()); return; }
    if (ev.kind === 'toast') return toast(ev.text);
    offline = false; clearTimeout(soon); soon = setTimeout(refresh, 60);
  });
  if (api.start) view = api.start();
  refresh();
  return { refresh, go };
}
