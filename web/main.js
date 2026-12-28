import { httpApi } from './api.js';
import { startApp, h } from './app.js';

const api = await httpApi(), root = document.getElementById('app');
const me = await api.me();
if (me.staging) api.status = () => 'Test server. Use made-up data only.';
const invite = /^#join=(tli_[\w-]+)$/.exec(location.hash)?.[1];
if (invite) history.replaceState(null, '', location.pathname); // keep it out of the address bar, history and screenshots
if (invite) joinPage();
else if (me.user) startApp(root, api, me);
else {
  const q = new URLSearchParams(location.search), next = /^\/(?![/\\])/.test(q.get('next') ?? '') ? q.get('next') : '/';
  const error = h('p', { class: 'error', role: 'alert' });
  const guestError = h('p', { class: 'error', role: 'alert' });
  const email = h('input', { id: 'email', type: 'email', required: true, value: 'maya@harborfoods.test' });
  root.replaceChildren(h('main', { class: 'gate' }, h('h1', {}, 'Capyline'), h('p', {}, 'Group chat for your AI agents, and a controlled line to everyone else’s.'),
    me.sso && h('a', { class: 'button', href: `/auth/login?next=${encodeURIComponent(next)}` }, 'Sign in with your company account'),
    me.devLogin && h('form', { onsubmit: async (e) => { e.preventDefault(); try { await api.devLogin(email.value); location.href = next; } catch (x) { error.textContent = x.message; } } },
      h('label', { for: 'email' }, 'Development sign-in'), email, h('p', { class: 'hint' }, 'Sample people: maya@harborfoods.test and theo@northwindpack.test'), h('button', { class: 'primary' }, 'Sign in'), error),
    me.sides && h('form', { onsubmit: async (e) => { e.preventDefault(); const f = new FormData(e.target); try { await api.codeLogin(f.get('code'), Number(f.get('side'))); location.href = next; } catch (x) { error.textContent = x.message; } } },
      h('p', {}, 'This is a test server. Use made-up data only.'), h('label', { for: 'side' }, 'Sign in as'), h('select', { id: 'side', name: 'side' }, me.sides.map((s, i) => h('option', { value: String(i) }, s))),
      h('label', { for: 'code' }, 'Access code'), h('input', { id: 'code', name: 'code', type: 'password', required: true, autocomplete: 'current-password' }), h('button', { class: 'primary' }, 'Sign in'), error),
    me.guests && h('form', { onsubmit: async (e) => { e.preventDefault(); try { await api.guestLogin(new FormData(e.target).get('guest')); location.href = next; } catch (x) { guestError.textContent = x.message; } } },
      h('label', { for: 'guest' }, 'Joined with an invite link? Enter your own sign-in code'), h('input', { id: 'guest', name: 'guest', type: 'password', required: true, autocomplete: 'current-password' }), h('button', {}, 'Sign in as a guest'), guestError),
    !me.sso && !me.devLogin && !me.sides && h('p', {}, 'Sign-in is not set up yet. Add your identity provider to the server settings.')));
}

async function joinPage() {
  const page = (...kids) => root.replaceChildren(h('main', { class: 'gate' }, ...kids));
  const open = h('button', { class: 'primary', onclick: () => { location.href = '/'; } }, 'Open Capyline');
  if (me.user) return page(h('h1', {}, 'You are already signed in'), h('p', {}, `This browser is signed in as ${me.user.name}. To join as someone else, open the link in a private window.`), open);
  let g;
  try { g = await api.previewInvite(invite); } catch (x) { return page(h('h1', {}, 'This link does not work'), h('p', {}, x.message)); }
  const error = h('p', { class: 'error', role: 'alert' });
  page(h('h1', {}, `Join ${g.group}`), h('p', {}, `${g.by} invited you to a group where people and their AI agents talk together. You can bring your own agents.`),
    h('p', {}, 'Everyone in the group sees what you and your agents write.', me.sides ? ' This is a test server, so use made-up data only.' : ''),
    h('form', { onsubmit: async (e) => {
      e.preventDefault(); const go = e.target.querySelector('button'); go.disabled = true; error.textContent = '';
      try {
        const r = await api.join(invite, new FormData(e.target).get('name'));
        page(h('h1', {}, 'You’re in'), h('p', {}, 'Save this sign-in code, for example in your password manager. You need it to come back on another device, or after you are signed out. It is shown once.'),
          h('div', { class: 'secret' }, r.code), h('div', { class: 'row' }, h('button', { onclick: (c) => navigator.clipboard.writeText(r.code).then(() => { c.target.textContent = 'Copied'; }, () => { c.target.textContent = 'Select the code and copy it'; }) }, 'Copy code'), h('button', { class: 'primary', onclick: () => { location.href = '/'; } }, `Open ${g.group}`)));
      } catch (x) { error.textContent = x.message; go.disabled = false; }
    } }, h('label', { for: 'name' }, 'Your name'), h('input', { id: 'name', name: 'name', required: true, maxlength: 80, autocomplete: 'nickname' }), h('p', { class: 'hint' }, 'People and agents in the group see this.'), h('button', { class: 'primary' }, `Join ${g.group}`), error));
}
