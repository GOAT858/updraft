// Updraft settings: one page. Which AI, your iPhone, permissions, instructions.
const api = window.updraft;
const $ = (id) => document.getElementById(id);
let state = null;
let choices = { current: null, options: [] };

const ENGINE_LABEL = { subscription: 'Claude', codex: 'ChatGPT', opencode: 'OpenCode', api: 'Claude API' };

function button(label, onclick, cls = '') {
  const b = document.createElement('button');
  b.textContent = label;
  b.className = cls;
  b.onclick = onclick;
  return b;
}

// ----- AI -----

function setStatus(ok, text, fix = '') {
  $('aiStatus').className = `status ${ok ? 'ok' : 'no'}`;
  $('aiStatusText').textContent = text;
  $('aiFix').hidden = !fix;
  $('aiFix').innerHTML = fix;
}

async function renderAI() {
  const s = state.settings;
  const engine = s.engine || 'subscription';
  document.querySelectorAll('#providers button').forEach((b) => b.classList.toggle('on', b.dataset.engine === engine));
  $('apiBox').hidden = engine !== 'api';
  setStatus(false, 'Checking…');

  const st = await api.invoke('engines:status');
  if (engine === 'subscription') {
    const c = st.claude;
    if (!c.installed) setStatus(false, 'Claude Code isn’t installed', 'Install Claude Code from claude.com/claude-code, then run <code>claude</code> in Terminal and type <code>/login</code>.');
    else if (c.loggedIn && c.viaSubscription) setStatus(true, `Ready · your Claude ${c.plan ? c.plan[0].toUpperCase() + c.plan.slice(1) : ''} plan`);
    else setStatus(false, 'Not signed in to your Claude plan', 'In Terminal, run <code>claude</code> and type <code>/login</code> with your Claude account.');
  } else if (engine === 'codex') {
    const c = st.codex;
    if (!c.installed) setStatus(false, 'Codex isn’t installed', 'Install OpenAI’s Codex, then run <code>codex login</code> in Terminal.');
    else if (c.loggedIn) setStatus(true, 'Ready · your ChatGPT plan', '');
    else setStatus(false, 'Not signed in to ChatGPT', 'In Terminal, run <code>codex login</code> with your ChatGPT account.');
  } else if (engine === 'opencode') {
    const o = st.opencode;
    if (!o.installed) setStatus(false, 'OpenCode isn’t installed', 'Install OpenCode from opencode.ai, then run <code>opencode auth login</code>.');
    else if (o.ready) setStatus(true, `Ready · ${o.providers.join(', ')}`);
    else setStatus(false, 'OpenCode has no providers', 'In Terminal, run <code>opencode auth login</code> to add one (OpenRouter, Google…).');
  } else {
    const a = await api.invoke('auth:status');
    const ok = a.method !== 'none';
    setStatus(ok, ok ? 'Ready · signed in to the Claude API' : 'Not signed in to the Claude API');
    $('signIn').hidden = ok;
    $('signOut').hidden = !(ok && a.method === 'oauth');
  }
  await renderModels();
}

async function renderModels() {
  const s = state.settings;
  const engine = s.engine || 'subscription';
  const sel = $('model');
  if (engine === 'codex') {
    $('modelField').hidden = false;
    sel.innerHTML = '<option>ChatGPT · your plan’s model</option>';
    sel.disabled = true;
    $('modelNote').textContent = 'Codex can’t switch off its own read-only shell, so ChatGPT could read files on this Mac.';
    return;
  }
  sel.disabled = false;
  sel.innerHTML = '<option>Loading…</option>';
  choices = await api.invoke('models:list');
  const mine = choices.options.filter((o) => o.engine === engine);
  sel.innerHTML = '';
  if (engine === 'opencode') {
    const def = document.createElement('option');
    def.value = '';
    def.textContent = 'OpenCode’s default';
    sel.appendChild(def);
  }
  let group = null, og = null;
  for (const o of mine) {
    if (o.group !== group) {
      group = o.group;
      og = document.createElement('optgroup');
      og.label = group;
      sel.appendChild(og);
    }
    const opt = document.createElement('option');
    opt.value = o.model;
    opt.textContent = `${o.label}${o.free ? ' · free' : ''}${o.worked === true ? ' · ✓ worked' : o.worked === false ? ' · ⚠ failed' : ''}`;
    og.appendChild(opt);
  }
  const cur = choices.current?.engine === engine ? choices.current.model : '';
  sel.value = cur;
  const picked = mine.find((o) => o.model === cur);
  $('modelNote').textContent = engine === 'opencode'
    ? (picked?.note ? `Last try failed: ${picked.note}` : `Only models that can see the screen and use tools are listed (${mine.length}).`)
    : engine === 'subscription' ? 'Uses your Claude plan’s limits. Each step sends a screenshot.' : '';
}

document.querySelectorAll('#providers button').forEach((b) => {
  b.onclick = async () => {
    const r = await api.invoke('settings:update', { engine: b.dataset.engine });
    state.settings = r.settings;
    renderAI();
  };
});
$('model').onchange = async () => {
  const engine = state.settings.engine || 'subscription';
  await api.invoke('models:set', { engine, model: $('model').value });
  state = await api.invoke('settings:get');
  renderModels();
};

// Claude API sign-in (through Anthropic's ant CLI).
$('signIn').onclick = async () => {
  $('signIn').disabled = true;
  $('codeBox').hidden = false;
  setStatus(false, 'Waiting for you to approve in the browser…');
  const r = await api.invoke('auth:signIn');
  $('codeBox').hidden = true;
  $('signIn').disabled = false;
  if (!r.ok) setStatus(false, 'Sign-in didn’t finish', r.error || '');
  renderAI();
};
$('sendCode').onclick = () => { api.send('auth:code', $('code').value); $('code').value = ''; };
$('signOut').onclick = async () => { await api.invoke('auth:signOut'); renderAI(); };

// ----- iPhone -----

async function renderPhone() {
  const p = await api.invoke('phone:state');
  const online = p.devices.filter((d) => d.online);
  $('phoneText').textContent = online.length
    ? `${online.map((d) => d.name).join(', ')} connected.`
    : p.devices.length ? `${p.devices.length} paired, none connected right now.` : 'Control this Mac from your iPhone, and watch its screen live.';
  $('connectPhone').textContent = p.devices.length ? 'Manage…' : 'Connect iPhone…';
}
$('connectPhone').onclick = () => api.send('phone:open');
api.on('phone:changed', renderPhone);

// ----- permissions -----

let lastPerms = null;
function pill(el, ok, text) {
  el.textContent = text;
  el.className = `pill ${ok ? 'ok' : ''}`;
  el.nextElementSibling.hidden = ok;
}
async function renderPerms() {
  const p = await api.invoke('perm:status');
  pill($('axState'), p.accessibility, p.accessibility ? 'Allowed' : 'Off');
  pill($('screenState'), p.screen === 'granted', p.screen === 'granted' ? 'Allowed' : 'Off');
  pill($('micState'), p.microphone === 'granted', p.microphone === 'granted' ? 'Allowed' : 'Off');
  if (lastPerms && !lastPerms.accessibility && p.accessibility) api.send('helper:restart');
  if (lastPerms && lastPerms.screen !== 'granted' && p.screen === 'granted') $('relaunchHint').hidden = false;
  lastPerms = p;
}
document.querySelectorAll('[data-perm]').forEach((b) => {
  b.onclick = async () => {
    await api.invoke('perm:request', b.dataset.perm);
    if (b.dataset.perm !== 'microphone') api.send('perm:open', b.dataset.perm);
    if (b.dataset.perm === 'screen') $('relaunchHint').hidden = false;
    renderPerms();
  };
});
$('relaunch').onclick = (e) => { e.preventDefault(); api.send('app:relaunch'); };
setInterval(renderPerms, 2000);

// ----- instructions and memory -----

function renderMemory(list) {
  $('memoryBox').hidden = !list.length;
  const ul = $('memory');
  ul.innerHTML = '';
  list.forEach((m, i) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = m.note;
    li.append(span, button('Forget', async () => renderMemory(await api.invoke('memory:forget', i)), 'link'));
    ul.appendChild(li);
  });
}
$('save').onclick = async () => {
  const r = await api.invoke('settings:update', { customInstructions: $('custom').value });
  state.settings = r.settings;
  $('saved').textContent = 'Saved. Used from the next request.';
  setTimeout(() => { $('saved').textContent = ''; }, 4000);
};
$('resetMemory').onclick = async () => renderMemory(await api.invoke('memory:reset'));

// ----- start -----

api.on('settings:changed', async () => {
  state = await api.invoke('settings:get');
  renderAI();
});
api.on('settings:tab', (t) => { (t === 'phone' ? $('phoneCard') : $('aiCard')).scrollIntoView({ behavior: 'smooth' }); });

(async () => {
  state = await api.invoke('settings:get');
  $('hk').textContent = (state.hotkey || state.settings.hotkey).replace('Control+', '⌃').replace('Alt+', '⌥').replace('Command+', '⌘').replace('Shift+', '⇧');
  $('custom').value = state.settings.customInstructions || '';
  renderMemory(state.memory);
  await Promise.all([renderAI(), renderPerms(), renderPhone()]);
})();
