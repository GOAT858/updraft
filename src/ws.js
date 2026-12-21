// A small WebSocket server side (RFC 6455), enough for the Updraft phone app:
// text and binary messages, fragmentation, ping/pong and close. No dependency.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 1 << 20; // phones only send small JSON messages

export function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

export function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode; // FIN + opcode; server frames are never masked
  return Buffer.concat([head, data]);
}

export class WsConnection extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    this.parts = [];
    this.partOpcode = 0;
    this.closed = false;
    this.lastSeen = Date.now();
    socket.setNoDelay(true);
    socket.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this._parse(); });
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
    this.pinger = setInterval(() => {
      if (Date.now() - this.lastSeen > 60000) return this.close(1001, 'timeout');
      this._write(9, Buffer.alloc(0));
    }, 20000);
    if (this.buf.length) this._parse();
  }

  get buffered() { return this.socket.writableLength; }

  send(obj) { this._write(1, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj))); }
  sendBinary(buf) { this._write(2, buf); }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const p = Buffer.alloc(2 + Buffer.byteLength(reason));
    p.writeUInt16BE(code, 0);
    p.write(reason, 2);
    this._write(8, p);
    this.socket.end();
    this._closed();
  }

  _write(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    try { this.socket.write(encodeFrame(opcode, payload)); } catch {}
  }

  _closed() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pinger);
    try { this.socket.destroy(); } catch {}
    this.emit('close');
  }

  _parse() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this.close(1009, 'too big');
        len = Number(big);
        off = 10;
      }
      if (!masked) return this.close(1002, 'client frames must be masked');
      if (len > MAX_MESSAGE) return this.close(1009, 'too big');
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4);
      const data = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);
      this.lastSeen = Date.now();
      this._frame(fin, opcode, data);
      if (this.closed) return;
    }
  }

  _frame(fin, opcode, data) {
    switch (opcode) {
      case 0: // continuation
        this.parts.push(data);
        if (Buffer.concat(this.parts).length > MAX_MESSAGE) return this.close(1009, 'too big');
        if (fin) this._message(this.partOpcode, Buffer.concat(this.parts.splice(0)));
        break;
      case 1: case 2:
        if (fin) this._message(opcode, data);
        else { this.partOpcode = opcode; this.parts = [data]; }
        break;
      case 8: this.close(1000); break;
      case 9: this._write(10, data); break; // ping -> pong
      case 10: break;                         // pong
      default: this.close(1002, 'bad opcode');
    }
  }

  _message(opcode, data) {
    if (opcode === 1) {
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
      this.emit('message', msg);
    }
  }
}

// Completes the HTTP upgrade. Returns a connection, or null after refusing it.
export function upgrade(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !key) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return null;
  }
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '', '',
  ].join('\r\n'));
  return new WsConnection(socket, head);
}
