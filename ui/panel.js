// The bar: a text box, a mic, Stop while Claude works, and one line above it.
const api = window.updraft;
const $ = (id) => document.getElementById(id);
const input = $('input'), line = $('line'), stopBtn = $('stop'), micBtn = $('mic'), confirmBox = $('confirm');

let running = false;
let listening = false;
let confirmId = null;
let lastEsc = 0;
let lineTimer = null;
let who = 'Claude';

function fit() {
  requestAnimationFrame(() => api.send('panel:resize', $('shell').offsetHeight + 16));
}

// One line above the bar: what Claude is doing, its answer, or a problem.
function say(text, { error = false, keep = false } = {}) {
  clearTimeout(lineTimer);
  line.textContent = text || '';
  line.title = text || '';
  line.className = error ? 'error' : '';
  line.hidden = !text;
  if (text && !keep) lineTimer = setTimeout(() => { line.hidden = true; fit(); }, 15000);
  fit();
}

function setRunning(on) {
  running = on;
  stopBtn.hidden = !on;
  input.placeholder = listening ? 'Listening…' : on ? `Tell ${who} something else…` : `Ask ${who}…`;
  fit();
}

function submit() {
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  api.send('panel:submit', text);
}

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); return; }
  if (e.key === 'Escape') {
    // One Esc hides the bar (Claude keeps working). Esc twice quickly stops Claude.
    e.preventDefault();
    const now = Date.now();
    if (running && now - lastEsc < 1000) api.send('panel:stop');
    else if (!running && input.value) input.value = '';
    else api.send('panel:hide');
    lastEsc = now;
  }
  if (e.key === 'n' && e.metaKey) { e.preventDefault(); api.send('panel:new'); say(''); }
  if (e.key === ',' && e.metaKey) { e.preventDefault(); api.send('panel:settings'); }
});

stopBtn.onclick = () => api.send('panel:stop');
$('close').onclick = () => api.send('panel:hide');
micBtn.onclick = () => api.send('panel:mic', !listening);
$('allow').onclick = () => answer(true);
$('deny').onclick = () => answer(false);
$('allowAll').onclick = () => answer('all');
document.addEventListener('keydown', (e) => {
  if (confirmId == null) return;
  if (e.key === 'Enter' && document.activeElement !== input) answer(true);
  if (e.key === 'Escape') answer(false);
});

function answer(ok) {
  if (confirmId == null) return;
  api.send('confirm:answer', { id: confirmId, ok });
}

// ----- agent events -----
api.on('agent:user', () => { setRunning(true); say('Working…', { keep: true }); });
api.on('agent:status', ({ state, text }) => {
  if (state === 'idle') {
    setRunning(false);
    if (text) say(text);
    return;
  }
  setRunning(true);
  if (text) say(text, { keep: true });
});
api.on('agent:reply', ({ text, kind }) => say(text, { error: kind === 'error' }));
api.on('agent:error', ({ text }) => say(text, { error: true }));
api.on('agent:remembered', ({ note }) => say(`Remembered: ${note}`));

api.on('confirm:show', ({ id, action, allowAll }) => {
  confirmId = id;
  confirmBox.hidden = false;
  $('allowAll').hidden = !allowAll;
  confirmBox.querySelector('.c-action').textContent = allowAll ? `Next step: ${action}` : `${who} wants to ${action.charAt(0).toLowerCase()}${action.slice(1)}`;
  fit();
  $('allow').focus();
});
api.on('confirm:hide', () => {
  confirmId = null;
  confirmBox.hidden = true;
  fit();
});

api.on('panel:shown', () => { input.focus(); input.select(); fit(); });
api.on('panel:focus', (focused) => { if (focused) input.focus(); });

// ----- voice -----
api.on('voice:state', ({ listening: on }) => {
  listening = on;
  micBtn.classList.toggle('on', on);
  setRunning(running);
});
api.on('voice:partial', (text) => { input.value = text; });
api.on('voice:final', (text) => { input.value = text; input.focus(); });
api.on('voice:sent', () => { input.value = ''; });
api.on('voice:error', (text) => say(text, { error: true }));
api.on('auth:changed', (s) => { if (s.method !== 'none') say(''); });

api.on('assistant', (a) => { who = a.name || 'AI'; setRunning(running); });

(async () => {
  const init = await api.invoke('panel:init');
  if (init.assistant) { who = init.assistant.name; setRunning(false); }
  if (init.hotkey) input.title = `Open or stop with ${init.hotkey}`;
  if (init.auth.method === 'none') say('Sign in to an AI provider in Settings to start.', { error: true, keep: true });
  else if (init.settings.target !== 'workspace' && (!init.permissions.accessibility || init.permissions.screen !== 'granted')) {
    say('Updraft needs Accessibility and Screen Recording. Open Settings.', { error: true, keep: true });
  }
  fit();
})();
