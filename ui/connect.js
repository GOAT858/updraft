// Connect iPhone: pair by QR code or 6-digit code, and see your phones.
const api = window.updraft;
const $ = (id) => document.getElementById(id);
let lastLink = null;
let justPaired = null;

const btText = {
  advertising: ['Bluetooth on', true], on: ['Bluetooth starting', true], starting: ['Bluetooth starting', true],
  off: ['Bluetooth off', false], unauthorized: ['Bluetooth not allowed', false], unsupported: ['No Bluetooth', false],
};

function chip(text, ok) {
  const c = document.createElement('span');
  c.className = `chip ${ok ? 'ok' : 'no'}`;
  c.textContent = text;
  return c;
}

async function render(p) {
  const on = p.enabled && p.running;
  $('off').hidden = on;
  $('offRow').hidden = !on;
  const status = $('status');
  status.innerHTML = '';
  if (on) {
    const addr = p.pairing?.addresses?.[0];
    status.append(chip(addr ? `Wi-Fi ${addr}` : 'No Wi-Fi', !!addr));
    const [t, ok] = btText[p.bluetooth?.state] || ['Bluetooth', false];
    status.append(chip(t, ok));
  }
  const code = on && p.pairing?.code;
  $('pairing').hidden = !code;
  $('idle').hidden = !on || !!code;
  if (code) {
    $('code').textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
    $('macName').textContent = p.pairing.name;
    const mins = Math.max(1, Math.round((p.pairing.expiresAt - Date.now()) / 60000));
    $('hint').textContent = `Works for ${mins} more minute${mins === 1 ? '' : 's'}, for one phone. Same Wi-Fi, or within Bluetooth range.`;
    if (p.link && p.link !== lastLink) {
      lastLink = p.link;
      $('qr').src = (await api.invoke('phone:qr', p.link)) || '';
    }
  } else {
    lastLink = null;
  }
  $('doneMsg').hidden = !justPaired;
  if (justPaired) $('doneMsg').textContent = `✓ ${justPaired} is connected. Use it to talk or type to Claude.`;

  $('phonesBox').hidden = !p.devices.length;
  const list = $('phones');
  list.innerHTML = '';
  for (const d of p.devices) {
    const row = document.createElement('div');
    row.className = 'phone';
    const dot = document.createElement('span');
    dot.className = `dot ${d.online ? 'on' : ''}`;
    const name = document.createElement('div');
    name.className = 'name';
    const n = document.createElement('div');
    n.textContent = d.name;
    const s = document.createElement('div');
    s.className = 'muted small';
    s.textContent = d.online
      ? `Connected ${d.via === 'bluetooth' ? 'over Bluetooth' : d.via === 'web' ? 'in Safari, over Wi-Fi' : 'over Wi-Fi'}`
      : d.lastSeen ? `Last connected ${new Date(d.lastSeen).toLocaleString()}` : 'Not connected yet';
    name.append(n, s);
    const rm = document.createElement('button');
    rm.textContent = 'Remove';
    rm.onclick = async () => render(await api.invoke('phone:remove', d.id));
    row.append(dot, name, rm);
    list.appendChild(row);
  }
}

$('pair').onclick = async () => { justPaired = null; render(await api.invoke('phone:pair')); };
$('cancel').onclick = async () => render(await api.invoke('phone:cancelPair'));
$('turnOn').onclick = async () => render(await api.invoke('phone:pair'));
$('turnOff').onclick = async () => render(await api.invoke('phone:enable', false));
api.on('phone:changed', render);
api.on('phone:paired', ({ name }) => { justPaired = name; });
setInterval(async () => render(await api.invoke('phone:state')), 5000);

// Opening this window means you want to connect: start pairing unless a phone
// is already connected.
(async () => {
  const p = await api.invoke('phone:state');
  if (!p.devices.some((d) => d.online)) render(await api.invoke('phone:pair'));
  else render(p);
})();
