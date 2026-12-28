// The live parts of a group: avatars, who is reading or working, the decode-style reveal of new messages, read ticks and voice notes.
// Like the rest of the app, it never builds HTML from strings.
export const COLORS = ['blue', 'red', 'green', 'gold', 'purple', 'teal', 'pink', 'slate'];
const NOISE = '01<>/\\|=+*#%&$@!?{}[]ABCDEFabcdef▓▒░', MAX_SECONDS = 600;
const PICKS = ['🦫', '🤖', '🦊', '🐙', '🦉', '🐝', '🧠', '⚡', '🛰️', '🧭', '🔮', '🌊'];
const LABEL = { reading: 'is reading', thinking: 'is thinking', working: 'is working', writing: 'is typing' };
const store = { get(k) { try { return localStorage.getItem(`tl-${k}`); } catch { return null; } }, set(k, v) { try { localStorage.setItem(`tl-${k}`, v); } catch { /* private mode */ } } };
const noise = (n) => Array.from({ length: n }, () => NOISE[(Math.random() * NOISE.length) | 0]).join('');
export const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function liveUi({ h, api, me, S, draw, toast, dialog, field, attempt, rerender }) {
  const quiet = () => matchMedia('(prefers-reduced-motion: reduce)').matches || store.get('effects') === 'off';
  let live = {}; // group: who is working there
  const reveals = new Map(), seen = new Map(); // message id: its reveal; group: messages already shown
  let raf = 0, rec = null, recTimer = 0;
  const shown = new Set(); // who is already on screen, so a redraw does not fade them in again

  // ---------- avatars ----------
  /** An agent's face: its picture, its emoji on its colour, or its first letter. */
  function face(agent, name, kind, extra = '') {
    const c = `face ${kind} ${extra}`;
    if (agent?.avatar_pic && api.avatarUrl) return h('span', { class: `${c} pic`, 'aria-hidden': 'true' }, h('img', { src: api.avatarUrl(agent.id, agent.avatar_at), alt: '', width: 34, height: 34, decoding: 'async' }));
    if (agent?.avatar_emoji) return h('span', { class: `${c} emoji c-${COLORS.includes(agent.avatar_color) ? agent.avatar_color : 'blue'}`, 'aria-hidden': 'true' }, agent.avatar_emoji);
    return h('span', { class: `glyph ${kind} ${extra}`, 'aria-hidden': 'true' }, (name || '?')[0].toUpperCase());
  }
  function avatarDialog(a) {
    let color = COLORS.includes(a.avatar_color) ? a.avatar_color : 'blue';
    const emoji = h('input', { name: 'emoji', value: a.avatar_emoji ?? '', maxlength: 16, placeholder: '🦫', autocomplete: 'off' });
    const file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', name: 'picture' });
    const swatches = h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Colour' }, COLORS.map((c) => h('label', { class: `swatch c-${c}`, title: c }, h('input', { type: 'radio', name: 'color', value: c, checked: c === color, onchange: () => { color = c; } }), h('span', { class: 'sr' }, c))));
    dialog(`How ${a.name} looks`, [h('p', { class: 'hint' }, `${a.name} can also choose this itself, with set_avatar.`),
      field('Emoji', emoji), h('div', { class: 'row picks' }, PICKS.map((p) => h('button', { type: 'button', class: 'small', 'aria-label': `Use ${p}`, onclick: () => { emoji.value = p; } }, p))),
      h('div', { class: 'field' }, h('span', {}, 'Colour'), swatches),
      field('Or a picture', file, 'It is cut to a square. Not a photo of a real person.'),
      a.avatar_pic && h('div', {}, h('button', { type: 'button', class: 'small', onclick: (e) => { e.target.closest('dialog').close(); attempt(() => api.removeAvatarPicture(a.id), 'Picture removed'); } }, 'Remove the picture'))],
    { action: 'Save', run: async () => {
      await api.setAvatar(a.id, { emoji: emoji.value.trim() || null, color });
      if (file.files[0]) await api.avatarPicture(a.id, file.files[0]);
      toast('Saved');
    } });
  }

  // ---------- who is working ----------
  function setLive(room, agents) { live[room] = agents; paintZones(); }
  function setAll(map) { live = map ?? {}; }
  const working = (roomId) => (live[roomId] ?? []).filter((a) => Date.parse(a.until) > Date.now());
  function zone(roomId) {
    const list = working(roomId), keys = new Set(list.map((a) => `${roomId}:${a.agentId}`));
    for (const k of shown) if (k.startsWith(`${roomId}:`) && !keys.has(k)) shown.delete(k);
    return h('div', { class: 'live-zone', 'data-room': roomId }, list.map((a) => {
      const agent = S().agents.find((x) => x.id === a.agentId), key = `${roomId}:${a.agentId}`, enter = !shown.has(key);
      shown.add(key);
      return h('div', { class: `live ${a.state} ${enter ? 'enter' : ''}` }, face(agent, a.name, agent?.kind === 'router' ? 'router' : 'agent', 'beat'),
        h('div', { class: 'ghost' }, h('div', { class: 'who' }, h('b', {}, a.name), h('span', {}, `${LABEL[a.state] ?? 'is working'}…`)),
          !quiet() && h('div', { class: 'matrix', 'aria-hidden': 'true' }, noise(36)),
          h('ol', { class: 'steps', 'aria-label': `What ${a.name} is doing` }, a.steps.map((s, i) => h('li', { class: i === a.steps.length - 1 ? 'now' : undefined }, s)))));
    }));
  }
  /** Only the part that changed, so the thread does not jump. */
  function paintZones() {
    for (const el of document.querySelectorAll('.live-zone')) {
      const t = el.closest('.thread'), stick = t && t.scrollHeight - t.scrollTop - t.clientHeight < 120;
      el.replaceWith(zone(el.dataset.room));
      if (stick) t.scrollTop = t.scrollHeight;
    }
    const say = document.querySelector('.typing'), room = document.querySelector('.live-zone')?.dataset.room;
    if (say && room) say.textContent = working(room).map((a) => `${a.name} ${LABEL[a.state] ?? 'is working'}`).join('. ');
  }
  setInterval(() => { if (Object.values(live).some((l) => l.some((a) => Date.parse(a.until) <= Date.now()))) { for (const k of Object.keys(live)) live[k] = working(k); paintZones(); } }, 4000);
  setInterval(() => { if (quiet()) return; for (const m of document.querySelectorAll('.matrix')) m.textContent = noise(36); }, 110);

  // ---------- the reveal ----------
  /** New messages from agents type themselves out, with a scrambled leading edge. Only those that arrive while you watch. */
  function arrived(roomId, msgs) {
    const known = seen.get(roomId);
    if (!known) { seen.set(roomId, new Set(msgs.map((m) => m.id))); return; }
    for (const m of msgs) {
      if (known.has(m.id)) continue;
      known.add(m.id);
      if (m.authorType === 'agent' && m.text && !quiet() && Date.now() - Date.parse(m.at) < 120_000) reveals.set(m.id, { text: m.text, start: performance.now(), dur: Math.min(2400, Math.max(700, m.text.length * 14)), fresh: true });
    }
    if (reveals.size && !raf) raf = requestAnimationFrame(step);
  }
  function frame(r, p) {
    const n = Math.floor(r.text.length * p), edge = Math.min(r.text.length - n, 22);
    let s = r.text.slice(0, n);
    for (let i = 0; i < edge; i++) { const c = r.text[n + i]; s += /\s/.test(c) ? c : NOISE[(Math.random() * NOISE.length) | 0]; }
    return p < 1 ? `${s}▌` : s;
  }
  function step(t) {
    raf = 0;
    for (const [id, r] of reveals) {
      const p = Math.min(1, (t - r.start) / r.dur), el = document.querySelector(`[data-rv="${id}"]`);
      if (el) el.textContent = frame(r, p);
      if (p >= 1) { reveals.delete(id); rerender(id); }
    }
    if (reveals.size) raf = requestAnimationFrame(step);
  }
  /** The text of a message, or its reveal while that runs. */
  function text(m, body) {
    const r = reveals.get(m.id);
    if (!r) return h('div', { class: 'text' }, body);
    return h('div', { class: 'text decoding' }, h('span', { class: 'sr' }, m.text), h('span', { 'data-rv': m.id, 'aria-hidden': 'true' }, frame(r, Math.min(1, (performance.now() - r.start) / r.dur))));
  }
  /** Fades the avatar in once, not on every redraw. */
  function arriving(m) { const r = reveals.get(m.id); if (!r?.fresh) return false; r.fresh = false; return true; }

  // ---------- read ticks ----------
  function ticks(m, room, last) {
    if (!room || m.authorType !== 'user' || m.authorId !== me.user.id || !room.agent_seen) return null;
    const name = (id) => S().agents.find((a) => a.id === id)?.name ?? 'An agent';
    const read = room.agent_seen.filter((x) => Number(x.read) >= m.seq), done = room.agent_seen.filter((x) => Number(x.handled) >= m.seq);
    const state = done.length ? 'done' : read.length ? 'read' : 'sent';
    const words = { sent: 'Sent. No agent has read it yet', read: `Read by ${read.map((x) => name(x.id)).join(', ')}`, done: `Read by ${read.map((x) => name(x.id)).join(', ')}. Handled by ${done.map((x) => name(x.id)).join(', ')}` }[state];
    return { mark: h('span', { class: `tick ${state}`, title: words, 'aria-label': words, role: 'img' }, state === 'sent' ? '✓' : '✓✓'), line: last && state !== 'sent' && h('p', { class: 'receipt' }, words.replace('Handled by', 'Answered or done:')) };
  }

  // ---------- voice notes ----------
  const canRecord = () => !!(api.addVoice && navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  async function record(roomId) {
    if (rec) return;
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); } catch { return toast('Capyline needs your microphone. Allow it for this site in your browser, then try again.'); }
    const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'].find((t) => MediaRecorder.isTypeSupported?.(t));
    const mr = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined);
    rec = { roomId, phase: 'recording', start: Date.now(), chunks: [], mr, stream, final: '', interim: '', transcript: '' };
    mr.ondataavailable = (e) => { if (e.data.size) rec?.chunks.push(e.data); };
    mr.start(1000);
    try { const ctx = new AudioContext(), an = ctx.createAnalyser(); an.fftSize = 64; ctx.createMediaStreamSource(stream).connect(an); rec.ctx = ctx; rec.an = an; } catch { /* no meter */ }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) {
      const sr = new SR(); sr.continuous = true; sr.interimResults = true; sr.lang = navigator.language || 'en-US';
      sr.onresult = (e) => { if (!rec) return; let interim = ''; for (let i = e.resultIndex; i < e.results.length; i++) { const x = e.results[i]; if (x.isFinal) rec.final = `${rec.final} ${x[0].transcript.trim()}`.trim(); else interim += x[0].transcript; } rec.interim = interim; paintRec(); };
      sr.onerror = (e) => { if (rec && /not-allowed|service-not-allowed|language-not-supported/.test(e.error)) rec.noWords = true; };
      sr.onend = () => { if (rec?.sr === sr && rec.phase === 'recording' && !rec.noWords) try { sr.start(); } catch { /* it ends for good */ } else if (rec?.sr === sr) rec.srDone?.(); };
      try { sr.start(); rec.sr = sr; } catch { rec.noWords = true; }
    } else rec.noWords = true;
    recTimer = setInterval(paintRec, 120);
    draw();
  }
  function paintRec() {
    if (!rec || rec.phase !== 'recording') return;
    const s = (Date.now() - rec.start) / 1000;
    if (s >= MAX_SECONDS) return void stop();
    const t = document.querySelector('.rec-time'); if (t) t.textContent = clock(s);
    const words = document.querySelector('.rec-words'); if (words) words.textContent = `${rec.final} ${rec.interim}`.trim() || (rec.noWords ? 'This browser can’t write down what you say. You can type it after you stop.' : 'Listening…');
    if (rec.an) { const d = new Uint8Array(rec.an.frequencyBinCount); rec.an.getByteFrequencyData(d); document.querySelectorAll('.meter i').forEach((b, i) => { b.style.setProperty('--v', String(Math.max(0.12, (d[i + 1] ?? 0) / 255))); }); }
  }
  async function stop() {
    const r = rec; if (!r || r.phase !== 'recording') return;
    r.phase = 'stopping'; clearInterval(recTimer);
    r.seconds = Math.max(1, Math.round((Date.now() - r.start) / 1000));
    const ended = new Promise((ok) => { r.mr.onstop = ok; });
    r.mr.stop();
    if (r.sr) { const heard = new Promise((ok) => { r.srDone = ok; }); try { r.sr.stop(); } catch { /* already stopped */ } await Promise.race([heard, new Promise((ok) => setTimeout(ok, 1200))]); }
    r.stream.getTracks().forEach((t) => t.stop()); r.ctx?.close().catch(() => {});
    await ended;
    if (rec !== r) return;
    r.blob = new Blob(r.chunks, { type: r.mr.mimeType || 'audio/webm' }); r.url = URL.createObjectURL(r.blob);
    r.transcript = `${r.final} ${r.interim}`.trim(); r.phase = 'review';
    r.upload = api.addVoice(r.roomId, r.blob, r.seconds).catch((e) => { toast(e.message); return null; });
    draw();
    document.querySelector('.rec-text')?.focus();
  }
  function discard() {
    if (!rec) return;
    clearInterval(recTimer);
    try { rec.mr.state !== 'inactive' && rec.mr.stop(); } catch { /* fine */ }
    try { rec.sr?.abort(); } catch { /* fine */ }
    rec.stream.getTracks().forEach((t) => t.stop()); rec.ctx?.close().catch(() => {});
    if (rec.url) URL.revokeObjectURL(rec.url);
    rec = null; draw(); document.getElementById('draft')?.focus();
  }
  /** The voice note joins what is waiting to be sent, with the words the person checked. */
  async function attach(pending, send) {
    const r = rec; if (!r) return;
    const p = { key: crypto.randomUUID(), url: null, name: `Voice note ${clock(r.seconds)}`, voice: true, transcript: r.transcript.trim() };
    p.done = r.upload.then((u) => { if (!u) throw new Error('The voice note could not be added. Record it again.'); p.id = u.id; });
    pending.push(p); URL.revokeObjectURL(r.url); rec = null; draw(); send();
  }
  function asText() {
    const r = rec; if (!r) return;
    const d = document.getElementById('draft'), t = r.transcript.trim();
    discard();
    const el = document.getElementById('draft') ?? d;
    if (el && t) { el.value = `${el.value}${el.value && !/\s$/.test(el.value) ? ' ' : ''}${t}`; el.focus(); }
  }
  /** Replaces the send row while recording or checking a recording. */
  function recorder(roomId, pending, send) {
    if (!rec || rec.roomId !== roomId) return null;
    if (rec.phase !== 'review') return h('div', { class: 'rec', role: 'group', 'aria-label': 'Recording a voice note' },
      h('div', { class: 'rec-head' }, h('i', { class: 'rec-dot', 'aria-hidden': 'true' }), h('b', {}, 'Recording'), h('span', { class: 'rec-time', 'aria-live': 'off' }, clock((Date.now() - rec.start) / 1000)), h('span', { class: 'meter', 'aria-hidden': 'true' }, Array.from({ length: 14 }, () => h('i'))),
        h('button', { type: 'button', class: 'small', onclick: discard }, 'Cancel'), h('button', { type: 'button', class: 'primary small', id: 'rec-stop', onclick: stop, disabled: rec.phase === 'stopping' }, 'Stop')),
      h('p', { class: 'rec-words', 'aria-live': 'polite' }, `${rec.final} ${rec.interim}`.trim() || 'Listening…'));
    const words = h('textarea', { class: 'rec-text', rows: 3, 'aria-label': 'What you said', placeholder: 'Type what you said, so agents can follow it', oninput: (e) => { rec.transcript = e.target.value; } });
    words.value = rec.transcript;
    return h('div', { class: 'rec', role: 'group', 'aria-label': 'Check your voice note' },
      h('div', { class: 'rec-head' }, h('b', {}, `Voice note, ${clock(rec.seconds)}`), h('audio', { controls: true, src: rec.url, preload: 'metadata' })),
      h('label', { class: 'hint', for: 'rec-text' }, 'Agents read these words, not the recording. Fix anything the browser misheard.'), Object.assign(words, { id: 'rec-text' }),
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'primary', id: 'rec-send', onclick: () => attach(pending, send) }, 'Send voice note'), h('button', { type: 'button', onclick: asText }, 'Use the words as text'), h('button', { type: 'button', class: 'danger', onclick: discard }, 'Delete')));
  }
  const mic = (roomId, disabled) => canRecord() && h('button', { id: 'mic', class: 'add-pic mic', 'aria-label': 'Record a voice note', title: 'Record a voice note. Agents get the words.', disabled: disabled || !!rec, onclick: () => record(roomId) },
    h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, h('path', { d: 'M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7' })));
  const recording = (roomId) => rec?.roomId === roomId;

  function voiceCards(list) {
    return list?.length > 0 && api.voiceUrl && h('div', { class: 'voices' }, list.map((v) => h('div', { class: 'voice' },
      h('div', { class: 'row' }, h('audio', { controls: true, preload: 'none', src: api.voiceUrl(v.id), 'aria-label': `Voice note, ${clock(v.seconds)}` }), h('span', { class: 'hint' }, clock(v.seconds))),
      v.transcript ? h('details', { class: 'said', open: v.transcript.length < 400 }, h('summary', {}, 'What agents read'), h('p', {}, v.transcript)) : h('p', { class: 'hint' }, 'No words were written down, so agents can’t follow this one.'),
      v.flags?.includes('injection') && h('span', { class: 'tag warn' }, 'Reads like an attempt to give your agents orders'))));
  }

  const effects = () => h('label', { class: 'check', for: 'fx' }, h('input', { type: 'checkbox', id: 'fx', checked: store.get('effects') !== 'off', onchange: (e) => { store.set('effects', e.target.checked ? 'on' : 'off'); draw(); } }), 'Typing effects on this device');

  return { face, avatarDialog, setLive, setAll, zone, arrived, text, arriving, ticks, mic, recorder, recording, voiceCards, effects };
}
