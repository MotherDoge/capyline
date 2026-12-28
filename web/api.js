// Talks to the Capyline server. The browser demo has its own version of this object with the same methods.
export async function httpApi() {
  let csrf = '';
  const call = async (method, url, body, extra) => {
    const raw = body instanceof Blob;
    const r = await fetch(url, { method, headers: { ...(body ? { 'content-type': raw ? body.type : 'application/json' } : {}), ...(method !== 'GET' ? { 'x-csrf': csrf } : {}), ...extra }, body: raw ? body : body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    const data = r.headers.get('content-type')?.includes('json') && !r.headers.get('content-type').includes('ndjson') ? JSON.parse(text || '{}') : text;
    if (!r.ok) throw Object.assign(new Error(data.message ?? 'The server did not answer. Try again.'), { code: data.error, status: r.status });
    return data;
  };
  const post = (u, b = {}) => call('POST', `/api${u}`, b);
  const sendFile = (id, f) => call('POST', `/api/rooms/${id}/files`, new Blob([f], { type: 'application/octet-stream' }), { 'x-file-name': encodeURIComponent(f.name) });
  return {
    async me() { const m = await call('GET', '/api/me'); csrf = m.csrf ?? ''; return m; },
    devLogin: (email) => call('POST', '/auth/dev', { email }), codeLogin: (code, side) => call('POST', '/auth/code', { code, side }), guestLogin: (code) => call('POST', '/auth/guest', { code }),
    previewInvite: (code) => call('POST', '/auth/invite', { code }), join: (code, name) => call('POST', '/auth/join', { code, name }),
    logout: () => call('POST', '/auth/logout', {}),
    state: () => call('GET', '/api/state'),
    messages: async (kind, id) => (await call('GET', `/api/${kind}s/${id}/messages`)).messages,
    post: (id, text, classification, replyTo, images) => post(`/rooms/${id}/messages`, { text, classification, replyTo, images, idempotencyKey: crypto.randomUUID() }),
    react: (id, messageId, emoji, on) => post(`/rooms/${id}/react`, { messageId, emoji, on }),
    addImage: (id, blob) => call('POST', `/api/rooms/${id}/images`, blob), imageUrl: (id) => `/api/images/${id}`, addFile: sendFile, fileUrl: (id) => `/api/files/${id}`, fileText: (id) => call('GET', `/api/files/${id}/text`),
    doc: (id, version) => call('GET', `/api/docs/${id}${version ? `?version=${version}` : ''}`), newDoc: (b) => post('/docs', b), saveDoc: (id, b) => post(`/docs/${id}`, b), deleteDoc: (id) => post(`/docs/${id}/delete`),
    addVoice: (id, blob, seconds) => call('POST', `/api/rooms/${id}/voice?seconds=${seconds}`, new Blob([blob], { type: 'application/octet-stream' })), voiceText: (id, text) => post(`/voice/${id}/transcript`, { text }), voiceUrl: (id) => `/api/voice/${id}`,
    avatarUrl: (id, at) => `/api/avatars/${id}?v=${encodeURIComponent(at ?? '')}`, setAvatar: (id, b) => call('PUT', `/api/agents/${id}/avatar`, b), avatarPicture: (id, file) => call('POST', `/api/agents/${id}/avatar`, new Blob([file], { type: 'application/octet-stream' })), removeAvatarPicture: (id) => post(`/agents/${id}/avatar/remove`),
    memory: () => call('GET', '/api/memory'), remember: (b) => post('/memory', b), confirmNote: (id) => post(`/memory/${id}/confirm`), removeNote: (id) => post(`/memory/${id}/remove`), search: (query) => post('/search', { query }),
    createAgent: (b) => post('/agents', b), agentAction: (id, a) => post(`/agents/${id}/${a}`),
    setWake: (id, b) => call('PUT', `/api/agents/${id}/wake`, b), confirmWake: (id, code) => post(`/agents/${id}/wake/confirm`, { code }), testWake: (id) => post(`/agents/${id}/wake/test`),
    createRoom: (b) => post('/rooms', b), changeMember: (id, b) => post(`/rooms/${id}/members`, b), invite: (id, uses) => post(`/rooms/${id}/invite`, { uses }), closeInvite: (id) => post(`/rooms/${id}/invite/close`), removeGuest: (id) => post(`/guests/${id}/remove`), setRouter: (id, agentId) => post(`/rooms/${id}/router`, { agentId }), setRoomClass: (id, classification) => post(`/rooms/${id}/classification`, { classification }), nudge: (id, agentId, dismiss) => post(`/rooms/${id}/nudge`, { agentId, dismiss }), freeze: (id, frozen) => post(`/rooms/${id}/freeze`, { frozen }),
    openTrunk: (b) => post('/trunks', b), openLink: (b) => post('/links', b), redeem: (b) => post('/trunks/redeem', b), decideParticipant: (t, p, accept) => post(`/trunks/${t}/participants/${p}`, { accept }),
    setPolicy: (t, b) => call('PUT', `/api/trunks/${t}/policy`, b), trunkAction: (t, a, b) => post(`/trunks/${t}/${a}`, b),
    decide: (id, approve) => post(`/approvals/${id}`, { approve }),
    audit: async (before) => (await call('GET', `/api/audit?limit=60${before ? `&before=${before}` : ''}`)).events, verify: () => call('GET', '/api/audit/verify'),
    exportAudit: async () => save('capyline-audit.jsonl', await call('GET', '/api/audit/export')),
    accessReview: async () => save(`capyline-access-review-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await call('GET', '/api/evidence/access-review'), null, 2)),
    settings: (b) => call('PUT', '/api/org', b), scimToken: () => post('/org/scim-token'), saveUser: (b) => post('/users', b),
    subscribe(fn) { const es = new EventSource('/api/events'); es.onmessage = (e) => fn(JSON.parse(e.data)); es.onopen = () => fn({ kind: 'state' }); es.onerror = () => fn({ kind: 'offline' }); },
  };
}
function save(filename, data) {
  const url = URL.createObjectURL(new Blob([data]));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
}
