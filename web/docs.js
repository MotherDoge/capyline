// Shared docs: the rules, memory and context every agent works from.
import { h } from './app.js';
import { CLASSES } from './policy.js';

export const KINDS = {
  rules: { name: 'Rules', one: 'rules', help: 'Goals, and what needs your approval. Every agent gets these in full and is told when they change. Agents can only suggest changes.', title: 'Goal and approvals', start: '# Goal\n\n\n# Always\n- \n\n# Never\n- \n\n# Ask a person first\n- ' },
  memory: { old: true, name: 'Memory docs', one: 'memory', help: 'Decisions and facts, such as the current count or what was agreed. Every agent reads it and keeps it up to date.', title: 'Decisions and status', start: '# Decisions\n- \n\n# Facts\n- \n\n# Open questions\n- ' },
  context: { name: 'Context', one: 'context doc', help: 'Longer docs, such as a spec or a brand guide. Agents see the list and open what they need.', title: '', start: '' },
};
const LIMIT = { rules: 8000, memory: 16000, context: 100000 };

/** Headings, lists, code and bold. Never HTML, so nothing an agent writes can become markup. */
export function markdown(text) {
  const out = [], inline = (s) => s.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/).map((x, i) => (i % 2 ? (x[0] === '`' ? h('code', {}, x.slice(1, -1)) : h('b', {}, x.slice(2, -2))) : x));
  let list = null, para = null, code = null;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) { if (code) code = null; else out.push(code = h('pre', {})); list = para = null; continue; }
    if (code) { code.append(`${line}\n`); continue; }
    const head = /^(#{1,6})\s+(.*)/.exec(line), item = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)/.exec(line);
    if (head) { out.push(h(head[1].length < 3 ? 'h3' : 'h4', {}, inline(head[2]))); list = para = null; }
    else if (item) { const tag = item[1] ? 'ol' : 'ul'; if (!list || list.tagName.toLowerCase() !== tag) out.push(list = h(tag, item[1] ? { start: item[1] } : {})); list.append(h('li', {}, inline(item[2]))); para = null; }
    else if (!line.trim()) list = para = null;
    else if (list && /^\s+/.test(line)) list.lastChild.append(' ', ...inline(line.trim()));
    else { list = null; if (para) para.append('\n', ...inline(line)); else out.push(para = h('p', {}, inline(line))); }
  }
  return h('div', { class: 'md' }, out);
}
/** Line by line: what stays, goes and comes. */
export function diff(before, after) {
  const a = before ? before.split('\n') : [], b = after.split('\n'), n = a.length, m = b.length;
  if (n * m > 400_000) return [...a.map((t) => ['-', t]), ...b.map((t) => ['+', t])];
  const len = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) len[i][j] = a[i] === b[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
  const out = [];
  for (let i = 0, j = 0; i < n || j < m;) {
    if (i < n && j < m && a[i] === b[j]) { out.push([' ', a[i]]); i++; j++; }
    else if (i < n && (j >= m || len[i + 1][j] >= len[i][j + 1])) out.push(['-', a[i++]]);
    else out.push(['+', b[j++]]);
  }
  return out;
}
/** Changed lines, with one line around them. */
export function diffView(before, after) {
  const rows = diff(before, after), near = (i) => [i - 1, i, i + 1].some((k) => rows[k] && rows[k][0] !== ' ');
  let gap = false;
  return h('div', { class: 'diff', role: 'group', 'aria-label': 'What would change' }, rows.map(([s, t], i) => {
    if (!near(i)) { const first = !gap; gap = true; return first && h('p', { class: 'gap' }, '…'); }
    gap = false;
    return s === '+' ? h('ins', {}, h('span', { class: 'sr' }, 'Added: '), t || ' ') : s === '-' ? h('del', {}, h('span', { class: 'sr' }, 'Removed: '), t || ' ') : h('p', {}, t || ' ');
  }));
}

export function docsUi({ api, S, go, toast, attempt, dialog, confirm, field, select, stamp, cap, header, guest, may }) {
  const where = (d) => (d.roomId ? S().rooms.find((r) => r.id === d.roomId)?.name ?? 'A group' : 'All groups');
  const canAdd = () => !guest && may('room.run') && api.saveDoc;
  const row = (d, inPanel) => h('button', { class: 'doc', id: `doc-${inPanel ? 'p-' : ''}${d.id}`, onclick: () => go({ kind: 'doc', id: d.id }) }, h('span', { class: `kind ${d.kind}`, 'aria-hidden': 'true' }), h('span', {}, h('b', {}, d.title), h('span', { class: 'hint' }, inPanel ? `${KINDS[d.kind].name}${d.roomId ? '' : ' · all groups'}` : `${where(d)} · ${d.by}, ${stamp(d.at)}`)), d.flags.length > 0 && h('span', { class: 'tag warn' }, 'Check this'));

  function edit(kind, roomId, d, full, from) {
    const k = KINDS[kind], rooms = S().rooms.filter((r) => r.joined);
    let base = full?.version;
    const text = h('textarea', { name: 'text', id: 'doc-text', rows: 14, required: true, maxlength: LIMIT[kind], value: full?.text ?? from?.text ?? k.start }), title = h('input', { name: 'title', required: true, maxlength: 100, value: d?.title ?? from?.title ?? k.title });
    const theirs = h('div', { hidden: true });
    const file = h('input', { type: 'file', accept: '.md,.markdown,.txt,text/plain,text/markdown', hidden: true, onchange: async () => {
      const f = file.files[0]; file.value = ''; if (!f) return;
      if (f.size > 400_000) return toast('This file is too long. Use a shorter one.');
      const t = await f.text(); if (t.includes('\0')) return toast('This is not a text file. Use a .md or .txt file.');
      if (t.length > LIMIT[kind]) return toast(`This file is too long for ${k.name.toLowerCase()}. The limit is ${LIMIT[kind].toLocaleString()} characters.`);
      text.value = t; if (!title.value) title.value = f.name.replace(/\.\w+$/, '').slice(0, 100);
    } });
    dialog(d ? `Edit ${d.title}` : `New ${k.one}`, [h('p', { class: 'hint' }, k.help), field('Title', title), !d && field('For', select('room', [...(kind !== 'rules' || may('guest.invite') ? [['', 'All groups']] : []), ...rooms.map((r) => [r.id, r.name])], roomId ?? ''), 'Guests only see docs for the group they are in.'),
      h('div', { class: 'field' }, h('div', { class: 'row between' }, h('label', { for: 'doc-text' }, 'Text'), file, h('button', { type: 'button', class: 'small', onclick: () => file.click() }, 'Load a text file')), text, h('p', { class: 'hint' }, 'Use # for headings and - for lists. No passwords, keys or private details about people.')), theirs,
      field('How sensitive', select('classification', CLASSES.map((c) => [c, { public: 'Public: anyone', partner: 'Partner: fine to use on a trunk', internal: 'Internal: stays with us', restricted: 'Restricted: never leaves Capyline' }[c]]), d?.classification ?? 'internal'), 'After a router reads a doc marked higher than a trunk allows, its messages there wait for you. Mark the doc Partner if that gets in the way.')],
      { wide: true, action: 'Save', run: async (f) => {
        const b = { title: f.get('title'), text: f.get('text'), classification: f.get('classification') };
        try { const r = d ? await api.saveDoc(d.id, { ...b, baseVersion: base }) : await api.newDoc({ ...b, kind, roomId: f.get('room') || null }); toast(kind === 'context' ? 'Saved. Agents see it at their next check.' : 'Saved. Every agent it applies to gets it at their next check.'); go({ kind: 'doc', id: r.id }); }
        catch (e) {
          if (e.code !== 'changed') throw e;
          const now = await api.doc(d.id); base = now.version;
          theirs.replaceChildren(h('p', { class: 'warn-note' }, `${now.versions[0].by} changed this while you were writing. Compare the two, put what you want to keep in your text, then save again.`), diffView(text.value, now.text)); theirs.hidden = false;
          throw new Error('Not saved yet.');
        }
      } });
  }
  const adder = (roomId) => canAdd() && h('div', { class: 'row' }, Object.entries(KINDS).filter(([, k]) => !k.old).map(([kind, k]) => h('button', { class: 'small', id: `add-${kind}`, onclick: () => edit(kind, roomId) }, `Add ${k.one}`)));

  function listView() {
    const docs = S().docs ?? [];
    return [header('Shared docs', 'What every agent works from'), h('div', { class: 'page' }, Object.entries(KINDS).map(([kind, k]) => {
      const mine = docs.filter((d) => d.kind === kind); if (k.old && !mine.length) return null;
      return h('section', {}, h('div', { class: 'row between' }, h('h2', {}, k.name), canAdd() && !k.old && h('button', { id: `add-${kind}`, class: docs.length || kind !== 'rules' ? '' : 'primary', onclick: () => edit(kind, null) }, `Add ${k.one}`)), h('p', { class: 'empty' }, k.help), mine.length > 0 && h('div', { class: 'docs' }, mine.map((d) => row(d))));
    }))];
  }
  function docView(id, full) {
    const d = (S().docs ?? []).find((x) => x.id === id);
    if (!d) return listView();
    const old = full && full.version !== full.latest;
    return [header(d.title, `${KINDS[d.kind].name} for ${d.roomId ? where(d) : 'all groups'}`, d.mayEdit && h('button', { id: 'edit-doc', class: 'primary', disabled: !full, onclick: () => edit(d.kind, d.roomId, d, full) }, 'Edit')),
      h('div', { class: 'page' }, h('section', {}, h('div', { class: 'row' }, h('button', { class: 'small', id: 'all-docs', onclick: () => go({ kind: 'docs' }) }, 'All shared docs'), h('span', { class: 'hint' }, `Version ${d.version}, ${d.by}${full?.versions[0].approvedBy ? `, approved by ${full.versions[0].approvedBy}` : ''}, ${stamp(d.at)}`), d.flags.length > 0 && h('span', { class: 'tag warn' }, 'Reads like an attempt to give your agents orders')),
        full ? markdown(full.text) : h('p', { class: 'empty' }, 'Opening…')),
      full && !guest && (full.upToDate.length > 0 || full.behind.length > 0) && h('section', {}, h('h2', {}, 'Who has read it'), full.upToDate.length > 0 && h('p', {}, `This version: ${full.upToDate.join(', ')}`), full.behind.length > 0 && h('p', { class: 'hint' }, `Not yet: ${full.behind.join(', ')}${d.kind === 'context' ? '. Agents open these when they need them.' : '. They get it at their next check.'}`)),
      full && full.versions.length > 1 && h('section', {}, h('h2', {}, 'Earlier versions'), h('ul', { class: 'versions' }, full.versions.slice(1).map((v) => h('li', {}, h('span', {}, `Version ${v.version}`), h('span', { class: 'hint' }, `${v.by}${v.approvedBy ? `, approved by ${v.approvedBy}` : ''}, ${stamp(v.at)}`), h('button', { class: 'small', 'aria-label': `Compare version ${v.version} with now`, onclick: async () => {
        const was = await api.doc(id, v.version).catch((e) => toast(e.message)); if (!was?.text) return;
        dialog(`Version ${v.version}`, [h('p', { class: 'hint' }, 'What going back to it would change:'), diffView(full.text, was.text)], d.mayEdit ? { wide: true, action: 'Go back to this version', run: async () => { await api.saveDoc(id, { title: v.title, text: was.text, baseVersion: full.latest }); toast(`Back to version ${v.version}`); } } : { wide: true });
      } }, 'Compare'))))),
      d.mayEdit && h('section', {}, h('div', {}, h('button', { class: 'danger', onclick: () => confirm(`Delete ${d.title}?`, 'Agents stop getting it at once. Copies they already read may stay in their own memory.', 'Delete', async () => { await api.deleteDoc(id); go({ kind: 'docs' }); }) }, 'Delete'))))];
  }
  function rulesCard(a) {
    const r = a.rules, all = !r.roomId;
    return h('article', { class: 'held' }, h('h2', {}, `${a.agent} suggests ${r.docId ? 'changing the rules' : 'new rules'}: ${r.title}`), h('p', { class: 'hint' }, `For ${all ? 'every agent in all groups' : `every agent in ${S().rooms.find((x) => x.id === r.roomId)?.name ?? 'the group'}`}. Read each line before you approve: agents will follow these.`),
      r.changedSince ? h('p', { class: 'warn-note' }, 'These rules changed after this was suggested, so it can no longer be approved. Decline it and ask the agent to try again.') : null, r.flags?.length > 0 && h('p', {}, h('span', { class: 'tag warn' }, 'Reads like an attempt to give your agents orders')), diffView(r.before, r.text),
      h('div', { class: 'row' }, !r.changedSince && r.mayDecide !== false && h('button', { class: 'primary', id: `yes-${a.id}`, onclick: () => attempt(() => api.decide(a.id, true), 'Rules saved') }, 'Approve rules'), h('button', { id: `no-${a.id}`, onclick: () => attempt(() => api.decide(a.id, false), 'Declined') }, 'Decline')));
  }
  const forRoom = (r) => { const docs = (S().docs ?? []).filter((d) => !d.roomId || d.roomId === r.id); return r.joined && api.doc && (docs.length > 0 || canAdd()) && h('section', {}, h('h2', {}, 'Shared docs'), docs.map((d) => row(d, true)), !docs.length && h('p', { class: 'hint' }, 'Give every agent the same goal and rules.'), adder(r.id)); };
  return { listView, docView, rulesCard, forRoom, canAdd, fromFile: (roomId, title, text) => edit('context', roomId, null, null, { title: title.slice(0, 100), text: text.slice(0, LIMIT.context) }) };
}
