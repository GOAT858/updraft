// Hidden window that keeps a live video feed of the screen running.
//
// Instead of taking a fresh screenshot for every step (slow), Updraft keeps the
// latest frame of a continuous screen stream, so a "screenshot" costs only an
// encode. It also watches frame-to-frame change, so after an action it can wait
// exactly as long as the screen is still moving, then look.
const api = window.updraft;

let track = null;
let latest = null;        // latest VideoFrame (or null when using the <video> path)
let video = null;
let lastChangeAt = 0;
let lastFrameAt = 0;
let prevSig = null;
let sigCanvas = new OffscreenCanvas(96, 60);
let sigCtx = sigCanvas.getContext('2d', { willReadFrequently: true });
let lastSigAt = 0;

function frameSize() {
  if (latest) return { w: latest.displayWidth, h: latest.displayHeight };
  if (video && video.videoWidth) return { w: video.videoWidth, h: video.videoHeight };
  return null;
}

function source() {
  return latest || (video && video.videoWidth ? video : null);
}

function signature(src) {
  sigCtx.drawImage(src, 0, 0, 96, 60);
  const data = sigCtx.getImageData(0, 0, 96, 60).data;
  const sig = new Uint8Array(96 * 60);
  for (let i = 0, j = 0; i < data.length; i += 4, j++) sig[j] = (data[i] * 3 + data[i + 1] * 6 + data[i + 2]) / 10;
  return sig;
}

function noteChange(src) {
  const now = performance.now();
  lastFrameAt = now;
  if (now - lastSigAt < 66) return;
  lastSigAt = now;
  const sig = signature(src);
  if (prevSig) {
    let diff = 0;
    for (let i = 0; i < sig.length; i++) diff += Math.abs(sig[i] - prevSig[i]);
    if (diff / sig.length > 0.6) lastChangeAt = now;
  } else {
    lastChangeAt = now;
  }
  prevSig = sig;
}

async function startStream() {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 20 }, audio: false });
  track = stream.getVideoTracks()[0];
  track.addEventListener('ended', () => api.send('capture:status', { live: false, reason: 'ended' }));
  if (typeof MediaStreamTrackProcessor !== 'undefined') {
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (latest) latest.close();
        latest = value;
        noteChange(value);
      }
    })();
  } else {
    video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    const tick = () => {
      if (video.videoWidth) noteChange(video);
      if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(tick);
      else setTimeout(tick, 50);
    };
    tick();
  }
  api.send('capture:status', { live: true });
}

async function waitForFirstFrame(ms = 3000) {
  const t0 = performance.now();
  while (!source() && performance.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30));
  if (!source()) throw new Error('No screen frames yet. Is Screen Recording allowed?');
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// region is in source-frame pixels: [x0, y0, x1, y1]
// masks are [x0, y0, x1, y1] in source-frame pixels: password fields and private apps.
function drawMasks(ctx, masks, sx, sy, kx, ky) {
  for (const [x0, y0, x1, y1] of masks || []) {
    const x = (x0 - sx) * kx, y = (y0 - sy) * ky, w = (x1 - x0) * kx, h = (y1 - y0) * ky;
    ctx.fillStyle = '#24212d';
    ctx.fillRect(x, y, w, h);
    if (w > 46 && h > 12) {
      ctx.fillStyle = '#a8a2b4';
      ctx.font = `${Math.max(9, Math.min(16, h * 0.55))}px -apple-system, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('hidden', x + w / 2, y + h / 2);
    }
  }
}

async function grab({ width, height, region, quality = 0.8, masks }) {
  await waitForFirstFrame();
  const src = source();
  const { w, h } = frameSize();
  const [sx, sy, sw, sh] = region ? [region[0], region[1], region[2] - region[0], region[3] - region[1]] : [0, 0, w, h];
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, width, height);
  drawMasks(ctx, masks, sx, sy, width / sw, height / sh);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  return { data: toBase64(await blob.arrayBuffer()), width, height, frameWidth: w, frameHeight: h, mediaType: 'image/jpeg' };
}

// Resolves once the screen has been still for quietMs (or maxMs has passed).
async function settle({ quietMs = 180, maxMs = 1500 }) {
  const t0 = performance.now();
  await new Promise((r) => setTimeout(r, 40)); // let the action's first frame land
  while (performance.now() - t0 < maxMs) {
    const now = performance.now();
    if (now - lastChangeAt >= quietMs && now - lastFrameAt < 500) break;
    if (now - lastFrameAt >= 500 && now - t0 > quietMs) break; // no new frames: macOS only sends frames on change
    await new Promise((r) => setTimeout(r, 30));
  }
  return { waitedMs: Math.round(performance.now() - t0) };
}

api.on('capture:request', async (req) => {
  try {
    let result;
    if (req.op === 'grab') result = await grab(req);
    else if (req.op === 'settle') result = await settle(req);
    else if (req.op === 'info') { await waitForFirstFrame(); result = frameSize(); }
    else throw new Error(`Unknown capture op ${req.op}`);
    api.send('capture:reply', { reqId: req.reqId, ok: true, result });
  } catch (e) {
    api.send('capture:reply', { reqId: req.reqId, ok: false, error: String(e?.message || e) });
  }
});

// Smoke tests load this page without starting the screen stream (no permission prompt).
if (!new URLSearchParams(location.search).has('smoke')) {
  startStream().catch((e) => api.send('capture:status', { live: false, reason: String(e?.message || e) }));
}
