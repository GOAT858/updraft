const api = window.updraft;
const $ = (id) => document.getElementById(id);
let state = null;
let loginUrl = null;

// ----- tabs -----
function showTab(name) {
  document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`));
  if (name === 'usage') renderUsage();
}
document.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
api.on('settings:tab', (t) => showTab(t === 'setup' ? 'setup' : t));
const initial = new URLSearchParams(location.search).get('tab');
if (initial) showTab(initial === 'setup' ? 'setup' : initial);

// ----- engine -----
let ocModelsLoaded = false;
let lastHealth = '';
const ocHealthChanged = (s) => JSON.stringify(s.modelHealth || {}) !== lastHealth;
async function renderProviders() {
  const s = state.settings;
  const st = await api.invoke('engines:status');
  const c = st.codex;
  $('codexText').innerHTML = !c.installed
    ? 'Install OpenAI’s <b>Codex</b> app, then run <code>codex login</code> in Terminal with your ChatGPT account.'
    : c.loggedIn ? `Ready: Codex is signed in${c.viaChatGPT ? ' with your ChatGPT plan' : ''}.` : 'Codex isn’t signed in. Open Terminal and run <code>codex login</code> with your ChatGPT account.';
  const o = st.opencode;
  $('ocText').innerHTML = !o.installed
    ? 'Install <b>OpenCode</b> from opencode.ai, then add a provider with <code>opencode auth login</code>.'
    : o.ready ? `Ready: OpenCode has ${o.providers.join(', ')}.` : 'OpenCode has no providers yet. Run <code>opencode auth login</code> in Terminal.';
  $('geminiText').textContent = st.gemini.installed
    ? 'Gemini: the Gemini CLI is installed. Pick a Google model under OpenCode, or ask for a Gemini engine.'
    : 'Gemini: pick a google/… model under OpenCode. The Gemini CLI isn’t installed.';
  const step = { subscription: st.claude.loggedIn && st.claude.viaSubscription, codex: c.loggedIn, opencode: o.ready };
  if (s.engine in step) $('step-engine').classList.toggle('done', !!step[s.engine]);
  if (s.engine === 'opencode' && o.installed && (!ocModelsLoaded || ocHealthChanged(s))) {
    ocModelsLoaded = true;
    lastHealth = JSON.stringify(s.modelHealth || {});
    const list = await api.invoke('opencode:models');
    const usable = list.filter((m) => m.usable);
    const health = s.modelHealth || {};
    const sel = $('ocModel');
    sel.innerHTML = '<option value="">OpenCode’s default</option>';
    const label = (m) => {
      const h = health[m.id];
      return `${m.name}${m.free ? ' · free' : ''}${h ? (h.ok ? ' · ✓ worked' : ' · ⚠ failed') : ''}`;
    };
    const group = (title, models) => {
      if (!models.length) return;
      const og = document.createElement('optgroup');
      og.label = title;
      for (const m of models) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = label(m);
        if (health[m.id] && !health[m.id].ok) opt.title = health[m.id].error || '';
        og.appendChild(opt);
      }
      sel.appendChild(og);
    };
    const worked = usable.filter((m) => health[m.id]?.ok);
    group('Worked on this Mac', worked);
    const names = { google: 'Google Gemini', openrouter: 'OpenRouter', opencode: 'OpenCode', vercel: 'Vercel AI Gateway' };
    const providers = [...new Set(usable.map((m) => m.provider))].sort((a, b) => (a === 'google' ? -1 : b === 'google' ? 1 : a.localeCompare(b)));
    for (const p of providers) group(names[p] || p, usable.filter((m) => m.provider === p && !health[m.id]?.ok));
    $('ocCount').textContent = list.length ? `Showing the ${usable.length} of ${list.length} models that can see the screen and use tools.` : '';
  }
  const h = (s.modelHealth || {})[s.opencodeModel || 'default'];
  $('ocHealth').textContent = h && !h.ok ? `Last try failed: ${h.error}` : '';
  $('ocModel').value = s.opencodeModel || '';
}
$('ocModel').onchange = () => update({ opencodeModel: $('ocModel').value });

async function renderEngine() {
  const s = state.settings;
  const engine = s.engine || 'subscription';
  const sub = engine === 'subscription';
  $('subBox').hidden = !sub;
  $('codexBox').hidden = engine !== 'codex';
  $('ocBox').hidden = engine !== 'opencode';
  $('account').style.opacity = engine === 'api' ? '1' : '0.55';
  renderProviders();
  if (engine === 'codex' || engine === 'opencode') return;
  $('ccModel').value = s.ccModel || 'default';
  const cc = await api.invoke('engine:status');
  const text = $('ccText');
  const actions = $('ccActions');
  actions.innerHTML = '';
  if (!cc.installed) {
    text.innerHTML = 'Install <b>Claude Code</b> and sign in with your Claude account. Updraft runs it for you, and your login stays inside Claude Code.';
    actions.append(button('Get Claude Code', () => window.open('https://claude.com/claude-code'), 'primary'));
  } else if (!cc.loggedIn || !cc.viaSubscription) {
    text.innerHTML = cc.loggedIn
      ? 'Claude Code is signed in with an API key or Console account, which uses API credits. To use your plan, open Terminal, run <code>claude</code>, and type <code>/login</code> with your Claude account.'
      : 'Claude Code isn’t signed in. Open Terminal, run <code>claude</code>, and type <code>/login</code> with your Claude account.';
    actions.append(button('Check again', renderEngine));
  } else {
    const plan = cc.plan ? cc.plan[0].toUpperCase() + cc.plan.slice(1) : 'your';
    text.textContent = `Ready: Claude Code is signed in with your Claude ${plan} plan.`;
  }
  $('step-engine').classList.toggle('done', sub ? !!(cc.loggedIn && cc.viaSubscription) : false);
  if (!sub) renderAuth().then((a) => $('step-engine').classList.toggle('done', a.method !== 'none'));
}
$('ccModel').onchange = () => update({ ccModel: $('ccModel').value });

// ----- account -----
function log(line) {
  const el = $('authLog');
  el.hidden = false;
  el.textContent += line;
  el.scrollTop = el.scrollHeight;
}
api.on('auth:log', log);
api.on('auth:url', (url) => { loginUrl = url; });

function button(label, onclick, cls = '') {
  const b = document.createElement('button');
  b.textContent = label;
  b.className = cls;
  b.onclick = onclick;
  return b;
}

async function renderAuth() {
  const s = await api.invoke('auth:status');
  const text = $('authText');
  const actions = $('authActions');
  actions.innerHTML = '';
  const signedIn = s.method !== 'none';
  $('step-account').classList.toggle('done', signedIn);
  if (s.method === 'oauth') {
    text.textContent = 'Signed in with Claude (OAuth). Updraft uses your Claude Console organization; the token refreshes on its own.';
    actions.append(button('Test', testAuth), button('Sign out', async () => { await api.invoke('auth:signOut'); renderAuth(); }, 'ghost'));
  } else if (s.method === 'saved_api_key' || s.method === 'env_api_key') {
    text.textContent = s.method === 'env_api_key'
      ? 'Using the ANTHROPIC_API_KEY environment variable.'
      : 'Using the API key saved in your keychain.';
    actions.append(button('Test', testAuth));
    if (s.antInstalled && !s.oauth.signedIn) actions.append(button('Sign in with Claude', signIn, 'primary'));
  } else if (!s.antInstalled) {
    text.innerHTML = 'Updraft signs in through <b>ant</b>, Anthropic’s official CLI. It opens your browser to approve, and no key is ever pasted.';
    actions.append(button(s.brewInstalled ? 'Install ant' : 'How to install', installAnt, 'primary'));
  } else {
    text.textContent = 'Sign in with your Claude Console account. Your browser opens to approve; Updraft never sees your password.';
    actions.append(button('Sign in with Claude', signIn, 'primary'));
  }
  return s;
}

async function installAnt() {
  const s = await api.invoke('auth:status');
  if (!s.brewInstalled) {
    log('Install Homebrew from https://brew.sh, then click Install again.\nOr, with Go: go install github.com/anthropics/anthropic-cli/v2/cmd/ant@latest\n');
    return;
  }
  log('Running: brew install anthropics/tap/ant\n');
  $('authActions').querySelectorAll('button').forEach((b) => (b.disabled = true));
  const r = await api.invoke('auth:installAnt');
  log(r.ok ? '\nInstalled.\n' : `\n${r.error}\n`);
  renderAuth();
}

async function signIn() {
  $('loginBox').hidden = false;
  $('authActions').querySelectorAll('button').forEach((b) => (b.disabled = true));
  $('authText').textContent = 'Waiting for you to approve in the browser…';
  const r = await api.invoke('auth:signIn');
  $('loginBox').hidden = true;
  if (r.ok) {
    $('authText').textContent = r.test?.ok ? 'Signed in. Claude is ready.' : `Signed in, but a test call failed: ${r.test?.error}`;
  } else {
    log(`\n${r.error}\n`);
  }
  setTimeout(renderAuth, r.ok ? 1500 : 0);
}

async function testAuth() {
  $('authText').textContent = 'Testing…';
  const r = await api.invoke('auth:test');
  $('authText').textContent = r.ok ? `Working. Claude answered (${r.model || 'models listed'}).` : r.error;
}

$('sendCode').onclick = () => { api.send('auth:code', $('code').value); $('code').value = ''; };
$('cancelLogin').onclick = () => api.send('auth:cancel');
$('loginUrl').onclick = (e) => { e.preventDefault(); if (loginUrl) window.open(loginUrl); };
$('saveKey').onclick = async () => {
  const r = await api.invoke('auth:saveKey', $('apiKey').value);
  $('apiKey').value = '';
  $('authText').textContent = r.ok ? 'Key saved and working.' : r.error;
  setTimeout(renderAuth, 1200);
};
$('clearKey').onclick = async () => { await api.invoke('auth:saveKey', ''); renderAuth(); };

// ----- permissions -----
function pill(el, ok, text) {
  el.textContent = text;
  el.className = `pill ${ok ? 'ok' : 'no'}`;
}

let lastPerms = null;
async function renderPerms() {
  const p = await api.invoke('perm:status');
  pill($('axState'), p.accessibility, p.accessibility ? 'Allowed' : 'Not allowed');
  pill($('screenState'), p.screen === 'granted', p.screen === 'granted' ? 'Allowed' : 'Not allowed');
  pill($('micState'), p.microphone === 'granted', p.microphone === 'granted' ? 'Allowed' : 'Not yet');
  $('step-ax').classList.toggle('done', p.accessibility);
  $('step-screen').classList.toggle('done', p.screen === 'granted');
  $('step-mic').classList.toggle('done', p.microphone === 'granted');
  $('voiceHint').hidden = p.packaged;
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

// ----- behavior -----
function renderSettings() {
  const s = state.settings;
  document.querySelectorAll('.seg').forEach((seg) => {
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', s[seg.dataset.key] === b.dataset.v));
  });
  $('model').value = s.model;
  $('safetyReviewer').checked = !!s.safetyReviewer;
  $('voiceAutoSend').checked = !!s.voiceAutoSend;
  $('instantCommands').checked = s.instantCommands !== false;
  $('takeover').checked = !!s.takeover;
  $('workspaceShow').checked = s.workspaceShow !== false;
  const ws = s.target === 'workspace';
  $('wsBox').hidden = !ws;
  document.querySelectorAll('.screen-only').forEach((t) => { t.hidden = !ws; });
  $('takeover').closest('label').style.opacity = ws ? '0.55' : '1';
  $('display').disabled = ws;
  $('maskSecrets').checked = s.maskSecrets !== false;
  $('mcpEnabled').checked = !!s.mcpEnabled;
  $('mcpHow').hidden = !s.mcpEnabled;
  if ($('display').options.length) $('display').value = s.display || 'primary';
  $('hotkey').value = state.hotkey || s.hotkey;
  $('hotkeyState').textContent = state.hotkey ? `Active: ${state.hotkey}` : 'Not registered';
  $('hk').textContent = (state.hotkey || s.hotkey).replace('Control+', '⌃').replace('Alt+', '⌥').replace('Command+', '⌘').replace('Shift+', '⇧');
  if (!document.activeElement || document.activeElement.id !== 'custom') $('custom').value = s.customInstructions || '';
}

async function update(patch) {
  const r = await api.invoke('settings:update', patch);
  state.settings = r.settings;
  state.hotkey = r.hotkey;
  renderSettings();
  if ('engine' in patch) renderEngine();
}

document.querySelectorAll('.seg').forEach((seg) => {
  seg.querySelectorAll('button').forEach((b) => (b.onclick = () => update({ [seg.dataset.key]: b.dataset.v })));
});
$('model').onchange = () => update({ model: $('model').value });
$('safetyReviewer').onchange = () => update({ safetyReviewer: $('safetyReviewer').checked });
$('voiceAutoSend').onchange = () => update({ voiceAutoSend: $('voiceAutoSend').checked });
$('instantCommands').onchange = () => update({ instantCommands: $('instantCommands').checked });
$('takeover').onchange = () => update({ takeover: $('takeover').checked });
$('workspaceShow').onchange = () => update({ workspaceShow: $('workspaceShow').checked });
$('openWs').onclick = () => api.send('ws:show');
$('clearWs').onclick = async () => {
  $('clearWs').disabled = true;
  $('wsState').textContent = 'Signing out…';
  await api.invoke('ws:clear');
  $('clearWs').disabled = false;
  $('wsState').textContent = 'Signed out of every site in the Workspace.';
};
$('maskSecrets').onchange = () => update({ maskSecrets: $('maskSecrets').checked });
$('mcpEnabled').onchange = () => update({ mcpEnabled: $('mcpEnabled').checked });
$('display').onchange = () => update({ display: $('display').value });

async function renderDisplays() {
  const list = await api.invoke('displays:list');
  const sel = $('display');
  sel.innerHTML = '';
  const main = document.createElement('option');
  main.value = 'primary';
  main.textContent = 'Main display';
  sel.appendChild(main);
  for (const d of list) {
    const o = document.createElement('option');
    o.value = d.id;
    o.textContent = d.label;
    sel.appendChild(o);
  }
  sel.value = state.settings.display || 'primary';
}

async function renderMcp() {
  const info = await api.invoke('mcp:info');
  $('mcpCmd').textContent = `claude mcp add updraft -- node "${info.serverPath}"`;
}
$('saveHotkey').onclick = () => update({ hotkey: $('hotkey').value.trim() || 'Control+Space' });
$('saveCustom').onclick = async () => {
  await update({ customInstructions: $('custom').value });
  $('customSaved').textContent = 'Saved. Applies to your next session.';
};

// ----- phone -----
function renderPhone(p) {
  const on = p.enabled && p.running;
  pill($('phoneState'), on, on ? 'On' : 'Off');
  $('phoneToggle').textContent = p.enabled ? 'Turn off' : 'Turn on';
  const bt = p.bluetooth || {};
  $('btState').textContent = !on ? '' : {
    advertising: `Bluetooth: on${bt.connections ? ` · ${bt.connections} phone${bt.connections === 1 ? '' : 's'} connected` : ''}.`,
    on: 'Bluetooth: starting…', starting: 'Bluetooth: starting…',
    off: 'Bluetooth is turned off on this Mac. Wi-Fi still works.',
    unauthorized: 'Bluetooth: not allowed. Turn on Updraft in System Settings → Privacy & Security → Bluetooth. Wi-Fi still works.',
    unsupported: 'This Mac has no Bluetooth LE. Wi-Fi still works.',
  }[bt.state] || (bt.error ? `Bluetooth: ${bt.error}` : '');
  const code = p.pairing && p.pairing.code;
  $('pairBox').hidden = !code;
  if (code) {
    $('pairCode').textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
    $('pairMac').textContent = p.pairing.name;
    const mins = Math.max(1, Math.round((p.pairing.expiresAt - Date.now()) / 60000));
    const addr = (p.pairing.addresses || [])[0];
    $('pairHint').textContent = `Works for ${mins} more minute${mins === 1 ? '' : 's'}. Your iPhone must be on the same Wi-Fi.${addr ? ` If it doesn't find this Mac, enter ${addr}:${p.pairing.port}.` : ''}`;
  }
  const ul = $('phones');
  ul.innerHTML = '';
  if (!p.devices.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No phones yet.';
    ul.appendChild(li);
  }
  for (const d of p.devices) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = `${d.name}${d.online ? ' · connected' : d.lastSeen ? ` · last seen ${new Date(d.lastSeen).toLocaleString()}` : ''}`;
    li.append(span, button('Remove', async () => renderPhone(await api.invoke('phone:remove', d.id)), 'ghost'));
    ul.appendChild(li);
  }
}
$('pairPhone').onclick = () => api.send('phone:open');
$('cancelPair').onclick = async () => renderPhone(await api.invoke('phone:cancelPair'));
$('phoneToggle').onclick = async () => {
  const p = await api.invoke('phone:state');
  renderPhone(await api.invoke('phone:enable', !p.enabled));
};
api.on('phone:changed', renderPhone);
setInterval(async () => { if (!$('tab-phone').classList.contains('active')) return; renderPhone(await api.invoke('phone:state')); }, 5000);

// ----- memory -----
function renderMemory(list) {
  const ul = $('memory');
  ul.innerHTML = '';
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Nothing yet. Say “remember that…” to Claude.';
    ul.appendChild(li);
    return;
  }
  list.forEach((m, i) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = m.note;
    li.append(span, button('Forget', async () => renderMemory(await api.invoke('memory:forget', i)), 'ghost'));
    ul.appendChild(li);
  });
}
$('resetMemory').onclick = async () => renderMemory(await api.invoke('memory:reset'));

// ----- usage -----
async function renderUsage() {
  const s = await api.invoke('settings:get');
  const u = s.usage;
  const mins = Math.round(u.activeSeconds / 60);
  $('uTime').textContent = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
  $('uTasks').textContent = String(u.tasks);
  $('uCost').textContent = `$${u.costUSD.toFixed(2)}`;
}

(async () => {
  state = await api.invoke('settings:get');
  await renderDisplays();
  renderSettings();
  renderMcp();
  renderMemory(state.memory);
  renderPhone(await api.invoke('phone:state'));
  await Promise.all([renderAuth(), renderPerms(), renderEngine()]);
})();
