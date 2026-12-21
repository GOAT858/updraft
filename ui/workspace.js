// The Workspace toolbar: where you can see what Claude is doing, browse, or stop it.
const api = window.updraft;
const $ = (id) => document.getElementById(id);
let editing = false;

function render(s) {
  $('back').disabled = !s.canBack;
  $('fwd').disabled = !s.canForward;
  $('reload').classList.toggle('loading', !!s.loading);
  if (!editing) $('url').value = s.home ? '' : s.url || '';
  const busy = s.task && s.task.state && s.task.state !== 'idle';
  const chip = $('chip');
  chip.className = busy ? 'busy' : s.blocked ? 'warn' : '';
  chip.textContent = busy ? (s.task.text || 'Claude is working') : (s.blocked || 'Ready');
  chip.title = chip.textContent;
  $('stop').hidden = !busy;
  document.title = s.home || !s.title ? 'Updraft Workspace' : `${s.title} · Updraft Workspace`;
}

api.on('ws:state', render);
$('url').addEventListener('focus', () => { editing = true; setTimeout(() => $('url').select(), 0); });
$('url').addEventListener('blur', () => { editing = false; });
$('url').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { api.send('ws:go', $('url').value); $('url').blur(); }
  if (e.key === 'Escape') $('url').blur();
});
for (const [id, what] of [['back', 'back'], ['fwd', 'forward'], ['reload', 'reload'], ['home', 'home']]) {
  $(id).onclick = () => api.send('ws:nav', what);
}
$('stop').onclick = () => api.send('panel:stop');
api.invoke('ws:state').then(render);
