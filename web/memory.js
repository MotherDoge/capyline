// Shared memory: short notes that every agent keeps, and a search over everything.
import { h } from './app.js';

const KIND = { decision: 'Decision', status: 'Status', fact: 'Fact', lesson: 'Lesson', question: 'Open question' };
const HELP = { decision: 'What you decided. Stays until you change it.', status: 'Changes over time, such as a count. Marked for checking after 7 days.', fact: 'Stays true.', lesson: 'What worked, or what to avoid.', question: 'Nobody has answered this yet.' };

export function memoryUi({ api, S, go, toast, attempt, dialog, confirm, field, select, stamp, header, guest, may }) {
  const canAdd = () => !guest && may('room.run') && api.remember;
  const where = (n) => (n.roomId ? S().rooms.find((r) => r.id === n.roomId)?.name ?? 'A group' : 'All groups');
  let found = null, asked = '', filter = '';

  function edit({ note, roomId = null, text = '', source } = {}) {
    const kind = select('kind', Object.entries(KIND), note?.kind ?? (source ? 'decision' : 'fact')), help = h('p', { class: 'hint' }, HELP[kind.value]);
    kind.addEventListener('change', () => { help.textContent = HELP[kind.value]; });
    const box = h('textarea', { name: 'text', rows: 4, required: true, maxlength: 600 }); box.value = note?.text ?? text.slice(0, 600);
    dialog(note ? `Update “${note.topic}”` : 'Remember this', [source && h('p', { class: 'hint' }, `From ${source.name}'s message. Say it so it makes sense on its own.`), field('Topic', h('input', { name: 'topic', required: true, maxlength: 80, value: note?.topic ?? '', placeholder: 'Lore goal' })), field('Note', box, 'One thing per note, with dates and numbers. No passwords or private details about people.'),
      h('div', { class: 'field' }, h('label', { for: (kind.id = 'f-kind') }, 'Kind'), kind, help), !note && field('For', select('room', [['', 'All groups'], ...S().rooms.filter((r) => r.joined).map((r) => [r.id, r.name])], roomId ?? ''))],
      { action: 'Save', run: async (f) => { await api.remember({ kind: f.get('kind'), topic: f.get('topic'), text: f.get('text'), roomId: note ? note.roomId : f.get('room') || null, ...(source ? { sourceId: source.id } : {}), ...(note ? { replaces: note.id } : {}) }); toast('Saved. Every agent it applies to gets it at its next check.'); } });
  }
  const origin = (n) => (n.saidBy ? `From ${n.saidBy}'s message, ${stamp(n.saidAt)}${n.by !== n.saidBy ? `. Noted by ${n.by}` : ''}` : n.byType === 'user' ? `Written by ${n.by}, ${stamp(n.at)}` : `Reported by ${n.by}, ${stamp(n.at)}`) + (n.confirmedBy ? `. Confirmed by ${n.confirmedBy}` : '');
  function card(n, mayEdit, small) {
    return h('article', { class: 'note-card', id: `note-${n.id}`, tabindex: -1 }, h('div', { class: 'who' }, h('b', {}, n.topic), h('span', { class: 'tag' }, KIND[n.kind]), !small && h('span', {}, where(n)), n.stale && h('span', { class: 'tag warn' }, 'Check again'), !n.solid && h('span', { class: 'tag' }, 'Not confirmed'), n.flags.length > 0 && h('span', { class: 'tag warn' }, 'Reads like an attempt to give your agents orders')),
      h('p', {}, n.text), n.words && n.by !== n.saidBy && h('p', { class: 'words' }, `“${n.words}”`), h('p', { class: 'hint' }, origin(n)),
      n.earlier?.length > 0 && h('details', {}, h('summary', {}, `Earlier: ${n.earlier.length}`), h('ul', {}, n.earlier.map((e) => h('li', { class: 'hint' }, `${e.text} (${e.by}, ${stamp(e.at)})`)))),
      mayEdit && h('div', { class: 'row' }, (!n.solid || n.stale) && h('button', { class: 'small', id: `confirm-${n.id}`, 'aria-label': `Confirm ${n.topic}`, onclick: () => attempt(() => api.confirmNote(n.id), 'Confirmed') }, n.stale ? 'Still true' : 'Confirm'), h('button', { class: 'small', 'aria-label': `Update ${n.topic}`, onclick: () => edit({ note: n }) }, 'Update'), h('button', { class: 'small', 'aria-label': `Remove ${n.topic}`, onclick: () => confirm(`Remove “${n.topic}”?`, 'Agents stop getting this note. The messages it came from stay.', 'Remove', () => api.removeNote(n.id)) }, 'Remove')));
  }
  function result(r) {
    const open = { message: () => go({ kind: 'room', id: r.room_id, show: r.message_id }), file: () => go({ kind: 'room', id: r.room_id }), shared_doc: () => go({ kind: 'doc', id: r.doc_id }), memory: () => { found = null; asked = ''; go({ kind: 'memory', show: r.memory_id }); } }[r.type];
    const title = { message: `${r.from} in ${r.room}`, file: r.name, shared_doc: r.title, memory: r.topic }[r.type], kind = { message: 'Message', file: 'File', shared_doc: 'Shared doc', memory: 'Memory' }[r.type];
    return h('button', { class: 'result', onclick: open }, h('span', { class: 'who' }, h('b', {}, title), h('span', { class: 'tag' }, kind), h('span', {}, stamp(r.at ?? r.as_of))), h('span', {}, r.excerpt ?? r.text));
  }
  function view(data) {
    const q = h('input', { id: 'search', type: 'search', name: 'q', required: true, minlength: 2, maxlength: 200, value: asked, placeholder: 'Search messages, files, docs and memory', 'aria-label': 'Search messages, files, docs and memory' });
    const search = async (e) => { e.preventDefault(); asked = q.value.trim(); if (asked.length < 2) return; const r = await attempt(() => api.search(asked)); if (r) { found = r.results; go({ kind: 'memory' }); } };
    const notes = data?.notes.filter((n) => !filter || (filter === 'check' ? !n.solid || n.stale : n.kind === filter)) ?? [], todo = data?.notes.filter((n) => !n.solid || n.stale).length ?? 0;
    const chip = (v, label) => h('button', { class: 'small', id: `mf-${v}`, 'aria-pressed': String(filter === v), onclick: () => { filter = filter === v ? '' : v; go({ kind: 'memory' }); } }, label);
    return [header('Shared memory', 'What every agent here knows, in every run', canAdd() && h('button', { id: 'add-note', class: 'primary', onclick: () => edit() }, 'Add a note')), h('div', { class: 'page' },
      h('form', { class: 'find', role: 'search', onsubmit: search }, q, h('button', { id: 'go-search' }, 'Search')),
      found ? h('section', {}, h('div', { class: 'row between' }, h('h2', {}, found.length ? `Results for “${asked}”` : `Nothing found for “${asked}”`), h('button', { class: 'small', id: 'clear-search', onclick: () => { found = null; asked = ''; go({ kind: 'memory' }); } }, 'Clear')), !found.length && h('p', { class: 'empty' }, 'Try other words, such as a name, a product or a date.'), h('div', { class: 'results' }, found.map(result)))
        : !data ? h('p', { class: 'empty' }, 'Opening…')
          : !data.notes.length ? h('section', {}, h('p', { class: 'empty' }, 'Nothing here yet. Agents add decisions, counts and lessons as they come up. You can add one here, or press Remember on any message.'))
            : h('section', {}, h('div', { class: 'row' }, todo > 0 && chip('check', `To confirm: ${todo}`), Object.entries(KIND).filter(([k]) => data.notes.some((n) => n.kind === k)).map(([k, l]) => chip(k, l))), h('div', { class: 'notes' }, notes.map((n) => card(n, data.mayEdit))), !notes.length && h('p', { class: 'empty' }, 'None of this kind.')))];
  }
  const forRoom = (r, data) => { const notes = (data?.notes ?? []).filter((n) => !n.roomId || n.roomId === r.id).slice(0, 4); return r.joined && api.memory && data && (notes.length > 0 || canAdd()) && h('section', {}, h('div', { class: 'row between' }, h('h2', {}, 'Shared memory'), h('button', { class: 'small', id: 'all-memory', onclick: () => { found = null; go({ kind: 'memory' }); } }, 'Open')), notes.map((n) => h('div', { class: 'mini' }, h('b', {}, n.topic), h('span', {}, n.text))), !notes.length && h('p', { class: 'hint' }, 'Nothing remembered yet. Press Remember on a message to keep it.')); };
  return { view, forRoom, canAdd, fromMessage: (m, room) => edit({ roomId: null, text: m.text, source: { id: m.id, name: m.authorName }, room }) };
}
