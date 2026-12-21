// Updraft in Safari: the same remote as the iPhone app, served by your Mac over
// your Wi-Fi. Pairs with the code from the QR code, then keeps a token in this
// browser. Voice comes from the keyboard's mic.
const $ = (id) => document.getElementById(id);
const TOKEN = 'updraft-token';
const SUGGESTIONS = ["What's on my screen?", 'Open my email', 'Scroll down', 'Find the weather for today'];

let ws = null;
let frameUrl = null;
let askId = null;
let retryTimer = null;
let everConnected = false;
let ai = { name: 'Claude', model: '' };
let choices = { current: null, options: [] };

// ----- the conversation -----

function scrollDown() { $('chat').scrollTop = $('chat').scrollHeight; }

function add(kind, text) {
  if (!text) return;
  $('empty').hidden = true;
  const el = document.createElement('div');
  if (kind === 'ai') {
    el.className = 'msg ai';
    const from = document.createElement('div');
    from.className = 'from';
    from.textContent = ai.name;
    const body = document.createElement('div');
    body.textContent = text;
    el.append(from, body);
  } else {
    el.className = kind === 'you' ? 'msg you' : kind === 'problem' ? 'problem' : 'note';
    el.textContent = text;
  }
  $('chat').appendChild(el);
  while ($('chat').children.length > 80) $('chat').children[1].remove();
  scrollDown();
}

function clearChat() {
  for (const el of [...$('chat').children]) if (el.id !== 'empty') el.remove();
  $('empty').hidden = false;
}

function setAI(a) {
  if (!a) return;
  ai = { name: a.name || 'AI', model: a.model || '' };
  $('ai').textContent = ai.model || ai.name;
  $('emptyTitle').textContent = `What should ${ai.name} do?`;
  $('askWho').textContent = `${ai.name} wants to`;
  setWorking(!$('stop').hidden, $('pillText').textContent);
}

function setWorking(on, text) {
  $('stop').hidden = !on;
  $('pill').hidden = !on;
  $('pillText').textContent = text || (on ? 'Working…' : '');
  $('input').placeholder = on ? `Tell ${ai.name} something else…` : `Ask ${ai.name}…`;
}

function chips() {
  const box = $('chips');
  box.innerHTML = '';
  for (const s of SUGGESTIONS) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.textContent = s;
    b.onclick = () => submit(s);
    box.appendChild(b);
  }
}

// ----- connecting -----

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(obj)); return true; }
  return false;
}

function showSetup(why) {
  $('app').hidden = true;
  $('setup').hidden = false;
  if (why) $('setupWhy').textContent = why;
}

function showApp() {
  $('setup').hidden = true;
  $('app').hidden = false;
}

function banner(text) {
  $('banner').hidden = !text;
  $('banner').textContent = text || '';
}

function connect() {
  clearTimeout(retryTimer);
  const code = new URLSearchParams(location.search).get('code');
  const token = localStorage.getItem(TOKEN);
  if (!code && !token) { showSetup(); return; }
  showApp();
  if (everConnected) banner('Reconnecting to your Mac…');
  ws = new WebSocket(`ws://${location.host}/`);
  ws.binaryType = 'blob';
  ws.onopen = () => {
    if (code) send({ type: 'pair', code, device: 'Safari on iPhone', via: 'web' });
    else send({ type: 'hello', token, via: 'web' });
  };
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return showFrame(e.data);
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    handle(m);
  };
  ws.onclose = () => {
    $('dot').classList.remove('on');
    setWorking(false);
    if (localStorage.getItem(TOKEN)) {
      banner('Can’t reach your Mac. Check it’s awake and on this Wi-Fi. Retrying…');
      retryTimer = setTimeout(connect, 3000);
    }
  };
}

function showFrame(blob) {
  const url = URL.createObjectURL(blob);
  $('frame').src = url;
  $('frame').hidden = false;
  $('wait').hidden = true;
  if (frameUrl) URL.revokeObjectURL(frameUrl);
  frameUrl = url;
}

function handle(m) {
  switch (m.type) {
    case 'paired':
      localStorage.setItem(TOKEN, m.token);
      history.replaceState(null, '', '/remote'); // the code is used up
      break;
    case 'pair-failed':
      history.replaceState(null, '', '/remote');
      // An old link reopened in a browser that's already paired: just reconnect.
      if (localStorage.getItem(TOKEN)) { ws.onclose = null; ws.close(); connect(); break; }
      showSetup(`${m.text} Then scan the new QR code.`);
      break;
    case 'unpaired':
      localStorage.removeItem(TOKEN);
      showSetup('This browser isn’t paired with your Mac anymore.');
      break;
    case 'welcome':
      everConnected = true;
      banner('');
      $('dot').classList.add('on');
      $('mac').textContent = m.mac || 'Your Mac';
      $('wait').textContent = 'Waiting for the screen…';
      setAI(m.assistant);
      if (m.status) setWorking(m.status.state !== 'idle', m.status.text);
      send({ type: 'video', on: true, maxWidth: Math.min(1280, Math.round(Math.max(screen.width, screen.height) * (devicePixelRatio || 2))), quality: 0.6, fps: 6 });
      break;
    case 'assistant': setAI(m); break;
    case 'models':
      choices = { current: m.current, options: m.options || [] };
      if (!$('models').hidden) renderModels();
      break;
    case 'status':
      setWorking(m.state !== 'idle', m.text);
      break;
    case 'user': if (m.source !== 'phone') add('you', m.text); break;
    case 'progress': add('note', m.text); break;
    case 'reply': add(m.kind === 'error' ? 'problem' : 'ai', m.text); break;
    case 'error': add('problem', m.text); break;
    case 'novideo':
      $('frame').hidden = true;
      $('wait').hidden = false;
      $('wait').textContent = 'Your Mac isn’t sharing its screen. On the Mac, allow Screen Recording for Updraft.';
      break;
    case 'confirm':
      askId = m.id;
      $('askWhat').textContent = m.action;
      $('allowAll').hidden = !m.allowAll;
      $('sheet').hidden = false;
      break;
    case 'confirm-clear':
      if (askId === m.id) { askId = null; $('sheet').hidden = true; }
      break;
    default: break;
  }
}

// ----- choosing the AI -----

function renderModels() {
  const q = $('findModel').value.trim().toLowerCase();
  const list = $('modelList');
  list.innerHTML = '';
  const cur = choices.current || {};
  const matches = choices.options.filter((o) => !q || `${o.label} ${o.group} ${o.model}`.toLowerCase().includes(q));
  if (!choices.options.length) {
    list.innerHTML = '<div class="more">Loading the list from your Mac…</div>';
    return;
  }
  let shown = 0, group = null;
  for (const o of matches) {
    if (shown >= 80) break;
    if (o.group !== group) {
      group = o.group;
      const g = document.createElement('div');
      g.className = 'group';
      g.textContent = group;
      list.appendChild(g);
    }
    const b = document.createElement('button');
    b.className = `item${o.ready === false ? ' off' : ''}`;
    const t = document.createElement('div');
    t.className = 't';
    const name = document.createElement('div');
    name.textContent = o.label;
    t.appendChild(name);
    const subText = o.ready === false ? o.fix : o.note || '';
    if (subText) { const sub = document.createElement('div'); sub.className = 'sub'; sub.textContent = subText; t.appendChild(sub); }
    b.appendChild(t);
    const tag = (text, cls = '') => { const x = document.createElement('span'); x.className = `tag ${cls}`; x.textContent = text; b.appendChild(x); };
    if (o.free) tag('free');
    if (o.worked === true) tag('worked', 'ok');
    if (o.worked === false) tag('failed', 'bad');
    if (o.engine === cur.engine && o.model === cur.model) { const x = document.createElement('span'); x.className = 'tick'; x.textContent = '✓'; b.appendChild(x); }
    b.onclick = () => {
      if (o.ready === false) { add('problem', o.fix); closeModels(); return; }
      send({ type: 'set-model', engine: o.engine, model: o.model });
      add('note', `Switched to ${o.label}.`);
      closeModels();
    };
    list.appendChild(b);
    shown++;
  }
  if (matches.length > shown) {
    const more = document.createElement('div');
    more.className = 'more';
    more.textContent = `${matches.length - shown} more. Search to find them.`;
    list.appendChild(more);
  }
  if (!matches.length) list.innerHTML = '<div class="more">No models match.</div>';
}

function openModels() {
  $('findModel').value = '';
  $('models').hidden = false;
  renderModels();
  send({ type: 'models' }); // a fresh list, in case sign-ins changed
}

function closeModels() { $('models').hidden = true; }

$('ai').onclick = openModels;
$('closeModels').onclick = closeModels;
$('findModel').addEventListener('input', renderModels);

// ----- doing things -----

function submit(text) {
  const t = String(text || '').trim();
  if (!t) return;
  if (!send({ type: 'submit', text: t })) { add('problem', 'Not connected to your Mac yet. Try again in a moment.'); return; }
  add('you', t);
  $('input').value = '';
  grow();
}

function answer(ok) {
  if (askId == null) return;
  send({ type: 'confirm', id: askId, ok });
  askId = null;
  $('sheet').hidden = true;
}

function grow() {
  const el = $('input');
  el.style.height = '40px';
  el.style.height = `${Math.min(120, el.scrollHeight)}px`;
  $('send').disabled = !el.value.trim();
}

$('form').onsubmit = (e) => { e.preventDefault(); submit($('input').value); };
$('input').addEventListener('input', grow);
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit($('input').value); }
});
$('stop').onclick = () => send({ type: 'stop' });
$('newChat').onclick = () => { clearChat(); send({ type: 'new' }); };
$('allow').onclick = () => answer(true);
$('allowAll').onclick = () => answer('all');
$('deny').onclick = () => answer(false);
$('screen').onclick = (e) => {
  if (e.target.closest('#closeFull')) return;
  if (!$('frame').hidden) { $('screen').classList.add('full'); $('closeFull').hidden = false; }
};
$('closeFull').onclick = () => { $('screen').classList.remove('full'); $('closeFull').hidden = true; };
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && (!ws || ws.readyState > 1)) connect();
});

chips();
setAI(ai);
connect();
