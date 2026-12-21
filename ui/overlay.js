// Draws what Claude is doing on a see-through layer over the screen. The window
// is click-through and hidden from screen capture, so Claude never sees it.
const api = window.updraft;
const layer = document.getElementById('layer');
const edge = document.getElementById('edge');
const cursor = document.getElementById('cursor');
const COLORS = { amber: '#ffb547', coral: '#ff6f61', sky: '#6ec6ff', lime: '#a6e36b', white: '#f4f1ea' };

let cursorPos = { x: -100, y: -100 };
let hideCursorTimer = null;
let anim = null;

function moveCursor(x, y, duration = 0) {
  cursor.classList.add('on');
  clearTimeout(hideCursorTimer);
  hideCursorTimer = setTimeout(() => cursor.classList.remove('on'), 2500);
  const from = { ...cursorPos };
  cursorPos = { x, y };
  if (anim) anim.cancel();
  anim = cursor.animate(
    [{ transform: `translate(${from.x}px, ${from.y}px)` }, { transform: `translate(${x}px, ${y}px)` }],
    { duration: Math.max(0, duration * 1000), easing: 'cubic-bezier(.2,.7,.3,1)', fill: 'forwards' },
  );
}

function ripple(x, y, count = 1) {
  for (let i = 0; i < count; i++) {
    setTimeout(() => {
      const r = document.createElement('div');
      r.className = 'ripple';
      r.style.left = `${x}px`;
      r.style.top = `${y}px`;
      layer.appendChild(r);
      setTimeout(() => r.remove(), 600);
    }, i * 110);
  }
}

function chip(text) {
  const c = document.createElement('div');
  c.className = 'chip';
  c.textContent = text;
  const x = Math.min(window.innerWidth - 200, Math.max(10, cursorPos.x + 18));
  const y = Math.min(window.innerHeight - 40, Math.max(10, cursorPos.y + 34));
  c.style.left = `${x}px`;
  c.style.top = `${y}px`;
  layer.appendChild(c);
  setTimeout(() => c.remove(), 1700);
}

function closeButton(el) {
  const x = document.createElement('button');
  x.className = 'x';
  x.textContent = '×';
  x.onclick = () => el.remove();
  return x;
}

function annotate(a) {
  const color = COLORS[a.color] || COLORS.amber;
  const el = document.createElement('div');
  el.className = `ann ${a.shape}`;
  el.style.setProperty('--c', color);
  if (a.shape === 'circle' || a.shape === 'highlight') {
    const r = a.rect || { x: a.point.x - 40, y: a.point.y - 40, w: 80, h: 80 };
    const pad = a.shape === 'circle' ? 10 : 4;
    Object.assign(el.style, {
      left: `${r.x - pad}px`, top: `${r.y - pad}px`, width: `${r.w + pad * 2}px`, height: `${r.h + pad * 2}px`,
    });
    if (a.text) {
      const label = document.createElement('div');
      label.className = 'label';
      label.textContent = a.text;
      label.appendChild(closeButton(el));
      el.appendChild(label);
    }
  } else if (a.shape === 'pointer') {
    Object.assign(el.style, { left: `${a.point.x}px`, top: `${a.point.y}px` });
    if (a.text) {
      const label = document.createElement('div');
      label.className = 'label';
      label.style.left = '0';
      label.textContent = a.text;
      label.appendChild(closeButton(el));
      el.appendChild(label);
    }
  } else if (a.shape === 'arrow') {
    // An arrow arriving at the point from the upper left, or from below near the top edge.
    const tip = a.point;
    const fromAbove = tip.y > 140;
    const start = { x: tip.x - 110, y: fromAbove ? tip.y - 90 : tip.y + 90 };
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', window.innerWidth);
    svg.setAttribute('height', window.innerHeight);
    svg.style.position = 'fixed';
    svg.style.left = '0';
    svg.style.top = '0';
    const ang = Math.atan2(tip.y - start.y, tip.x - start.x);
    const head = (d) => `${tip.x - 16 * Math.cos(ang + d)},${tip.y - 16 * Math.sin(ang + d)}`;
    svg.innerHTML = `
      <path d="M${start.x},${start.y} Q${start.x + 70},${(start.y + tip.y) / 2 + (fromAbove ? -30 : 30)} ${tip.x},${tip.y}"
        fill="none" stroke="${color}" stroke-width="4" stroke-linecap="round"/>
      <polygon points="${tip.x},${tip.y} ${head(0.45)} ${head(-0.45)}" fill="${color}"/>`;
    el.appendChild(svg);
    el.style.left = '0';
    el.style.top = '0';
    if (a.text) {
      const label = document.createElement('div');
      label.className = 'label';
      label.style.position = 'fixed';
      label.style.left = `${Math.max(8, start.x - 60)}px`;
      label.style.top = fromAbove ? `${Math.max(8, start.y - 44)}px` : `${start.y + 10}px`;
      label.textContent = a.text;
      label.appendChild(closeButton(el));
      el.appendChild(label);
    }
  } else {
    el.className = 'ann note';
    el.style.setProperty('--c', color);
    el.textContent = a.text || '';
    el.appendChild(closeButton(el));
    const x = Math.min(window.innerWidth - 300, Math.max(8, a.point.x + 12));
    const y = Math.min(window.innerHeight - 80, Math.max(8, a.point.y + 12));
    Object.assign(el.style, { left: `${x}px`, top: `${y}px` });
  }
  layer.appendChild(el);
}

// The window ignores the mouse, except over a note's close button.
document.addEventListener('mousemove', (e) => {
  const over = e.target.closest && e.target.closest('.x');
  api.send('overlay:interactive', !!over);
});

api.on('overlay', (m) => {
  switch (m.type) {
    case 'name':
      cursor.querySelector('.tag').textContent = m.name || 'AI';
      break;
    case 'active':
      edge.classList.toggle('on', !!m.on);
      edge.classList.toggle('paused', m.state === 'paused' || m.state === 'waiting');
      if (!m.on) cursor.classList.remove('on');
      break;
    case 'cursor':
      moveCursor(m.x, m.y, m.duration || 0);
      break;
    case 'click':
      moveCursor(m.x, m.y, 0);
      ripple(m.x, m.y, m.count || 1);
      break;
    case 'drag':
      moveCursor(m.from.x, m.from.y, 0);
      setTimeout(() => moveCursor(m.to.x, m.to.y, m.duration || 0.25), 30);
      break;
    case 'scroll':
      moveCursor(m.x, m.y, 0);
      chip(m.direction === 'up' ? '↑ scrolling' : m.direction === 'down' ? '↓ scrolling' : `scrolling ${m.direction}`);
      break;
    case 'typing':
      chip(`⌨ ${m.text}`);
      break;
    case 'key':
      chip(`⌨ ${m.text}${m.repeat > 1 ? ` ×${m.repeat}` : ''}`);
      break;
    case 'annotate':
      annotate(m);
      break;
    case 'target': {
      layer.querySelectorAll('.target').forEach((n) => n.remove());
      const t = document.createElement('div');
      t.className = 'target';
      t.style.left = `${m.x}px`;
      t.style.top = `${m.y}px`;
      layer.appendChild(t);
      break;
    }
    case 'target-clear':
      layer.querySelectorAll('.target').forEach((n) => n.remove());
      break;
    case 'clear':
      layer.querySelectorAll('.ann').forEach((n) => n.remove());
      break;
    default:
      break;
  }
});
