// Updraft in Safari: the same remote as the iPhone app, served by your Mac over
// your Wi-Fi. Pairs with the code from the QR code, then keeps a token in this
// browser. Voice comes from the keyboard's mic.
const $ = (id) => document.getElementById(id);
const TOKEN = 'updraft-token';
let ws = null;
let frameUrl = null;
let working = false;
let askId = null;
let retryTimer = null;

function add(cls, text) {
  if (!text) return;
  const el = document.createElement('div');
  el.className = cls;
  el.textContent = text;
  $('log').appendChild(el);
  while ($('log').children.length > 60) $('log').firstChild.remove();
  $('log').scrollTop = $('log').scrollHeight;
}

function setWorking(on, text) {
  working = on;
  $('stop').hidden = !on;
  $('send').hidden = on;
  $('status').hidden = !on || !text;
  $('status').textContent = text || '';
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function connect() {
  clearTimeout(retryTimer);
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  const token = localStorage.getItem(TOKEN);
  if (!code && !token) {
    $('placeholder').textContent = 'Not paired yet. On your Mac, open Updraft → Connect iPhone, and scan the QR code.';
    return;
  }
  ws = new WebSocket(`ws://${location.host}/`);
  ws.binaryType = 'blob';
  ws.onopen = () => {
    if (code) send({ type: 'pair', code, device: 'Safari on iPhone', via: 'web' });
    else send({ type: 'hello', token, via: 'web' });
  };
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      const url = URL.createObjectURL(e.data);
      $('frame').src = url;
      $('frame').hidden = false;
      $('placeholder').hidden = true;
      if (frameUrl) URL.revokeObjectURL(frameUrl);
      frameUrl = url;
      return;
    }
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    handle(m);
  };
  ws.onclose = () => {
    $('dot').classList.remove('on');
    setWorking(false);
    if (localStorage.getItem(TOKEN)) retryTimer = setTimeout(connect, 3000);
  };
}

function handle(m) {
  switch (m.type) {
    case 'paired':
      localStorage.setItem(TOKEN, m.token);
      history.replaceState(null, '', '/remote'); // the code is used up
      break;
    case 'pair-failed':
      add('error', m.text);
      history.replaceState(null, '', '/remote');
      break;
    case 'unpaired':
      localStorage.removeItem(TOKEN);
      $('frame').hidden = true;
      $('placeholder').hidden = false;
      $('placeholder').textContent = 'This browser isn’t paired with your Mac anymore. Open Updraft → Connect iPhone on the Mac and scan the QR code again.';
      break;
    case 'welcome':
      $('dot').classList.add('on');
      $('mac').textContent = m.mac || 'Your Mac';
      $('placeholder').textContent = 'Waiting for video…';
      if (m.status) setWorking(m.status.state !== 'idle', m.status.text);
      send({ type: 'video', on: true, maxWidth: Math.min(1280, Math.round(Math.max(screen.width, screen.height) * (devicePixelRatio || 2))), quality: 0.6, fps: 6 });
      break;
    case 'status': setWorking(m.state !== 'idle', m.text); break;
    case 'user': if (m.source !== 'phone') add('you', m.text); break;
    case 'progress': add('note', m.text); break;
    case 'reply': add(m.kind === 'error' ? 'error' : '', m.text); break;
    case 'error': add('error', m.text); break;
    case 'novideo':
      $('placeholder').hidden = false;
      $('frame').hidden = true;
      $('placeholder').textContent = 'Your Mac isn’t sharing its screen. Check Screen Recording for Updraft on the Mac.';
      break;
    case 'confirm':
      askId = m.id;
      $('askAction').textContent = m.action;
      $('allowAll').hidden = !m.allowAll;
      $('ask').hidden = false;
      break;
    case 'confirm-clear':
      if (askId === m.id) { askId = null; $('ask').hidden = true; }
      break;
    default: break;
  }
}

function answer(ok) {
  if (askId == null) return;
  send({ type: 'confirm', id: askId, ok });
  askId = null;
  $('ask').hidden = true;
}

$('form').onsubmit = (e) => {
  e.preventDefault();
  const text = $('input').value.trim();
  if (!text) return;
  $('input').value = '';
  add('you', text);
  send({ type: 'submit', text });
};
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('form').requestSubmit(); }
});
$('stop').onclick = () => send({ type: 'stop' });
$('newSession').onclick = () => { $('log').innerHTML = ''; send({ type: 'new' }); };
$('allow').onclick = () => answer(true);
$('allowAll').onclick = () => answer('all');
$('deny').onclick = () => answer(false);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && (!ws || ws.readyState > 1)) connect();
});
connect();
