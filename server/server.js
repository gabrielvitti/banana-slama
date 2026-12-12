// Banana Slama online server.
// Serves the game page and runs WebSocket rooms. The host's game runs the match; this server only
// passes messages between the host and up to 3 guests in the same room. No packages needed (Node 18+).
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = +process.env.PORT || 8080;
const PAGE = path.join(__dirname, 'public', 'index.html');
const ASSETS = path.join(__dirname, 'public', 'assets');
const ASSET_TYPES = { '.jpg': 'image/jpeg', '.png': 'image/png' };
const MAX_ROOMS = 300, MAX_GUESTS = 3, MAX_MSG = 256 * 1024;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ'; // no I, L or O: easy to read out loud

const rooms = new Map(); // code -> { host, guests: Map<id, conn>, nextId, created }

/* ---------- HTTP: the game page, its pictures and a health check ---------- */
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok ' + rooms.size + ' rooms'); return; }
  if (url === '/' || url === '/index.html') {
    fs.readFile(PAGE, (err, buf) => {
      if (err) { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('Game page missing: run npm run sync'); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); res.end(buf);
    });
    return;
  }
  // Textures and the sky picture the game loads (public/assets, copied from ../assets).
  if (url.startsWith('/assets/')) {
    let rel; try { rel = decodeURIComponent(url.slice(8)); } catch (e) { rel = ''; }
    const file = path.normalize(path.join(ASSETS, rel)), type = ASSET_TYPES[path.extname(file).toLowerCase()];
    if (!rel || !type || !file.startsWith(ASSETS + path.sep)) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); return; }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); return; }
      res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=3600' }); res.end(buf);
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found');
});

/* ---------- a small WebSocket implementation (RFC 6455, text frames) ---------- */
class Conn {
  constructor(sock) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.frag = null; this.open = true; this.alive = true;
    this.room = null; this.role = null; this.id = 0; this.name = '';
    sock.setNoDelay(true);
    sock.on('data', d => this.onData(d));
    sock.on('close', () => this.closed());
    sock.on('error', () => this.closed());
  }
  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.open) {
      const b = this.buf; if (b.length < 2) return;
      const fin = b[0] & 0x80, op = b[0] & 0x0f, masked = b[1] & 0x80; let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; const hi = b.readUInt32BE(2); len = b.readUInt32BE(6); if (hi) return this.kill(); off = 10; }
      if (len > MAX_MSG) return this.kill();
      if (!masked) return this.kill(); // browsers always mask
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4), data = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      if (op === 8) { this.frame(8, Buffer.alloc(0)); return this.kill(); }
      if (op === 9) { this.frame(10, data); continue; }
      if (op === 10) { this.alive = true; continue; }
      if (op === 1 || op === 2) { if (fin) this.onText(data.toString('utf8')); else this.frag = [data]; continue; }
      if (op === 0 && this.frag) { this.frag.push(data); if (Buffer.concat(this.frag).length > MAX_MSG) return this.kill(); if (fin) { const all = Buffer.concat(this.frag); this.frag = null; this.onText(all.toString('utf8')); } continue; }
    }
  }
  frame(op, payload) {
    if (!this.open) return;
    const n = payload.length; let head;
    if (n < 126) { head = Buffer.alloc(2); head[1] = n; }
    else if (n < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(n, 2); }
    else { head = Buffer.alloc(10); head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(n, 6); }
    head[0] = 0x80 | op;
    this.sock.write(Buffer.concat([head, payload]));
  }
  send(obj) { this.frame(1, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj))); }
  kill() { if (!this.open) return; this.open = false; try { this.sock.end(); } catch (e) {} setTimeout(() => this.sock.destroy(), 1000); this.closed(); }
  closed() { if (this.gone) return; this.gone = true; this.open = false; leave(this); }
  onText(txt) { let m; try { m = JSON.parse(txt); } catch (e) { return; } if (m && typeof m === 'object') handle(this, m); }
}

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  new Conn(sock);
});

/* ---------- rooms ---------- */
const cleanName = n => String(n || '').replace(/[^\p{L}\p{N} _.'-]/gu, '').trim().slice(0, 14) || 'Monkey';
function newCode() { for (let t = 0; t < 50; t++) { let c = ''; for (let i = 0; i < 4; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]; if (!rooms.has(c)) return c; } return null; }

function handle(c, m) {
  if (m.t === 'host' && !c.room) {
    if (rooms.size >= MAX_ROOMS) return c.send({ t: 'err', msg: 'The server is full. Try again in a bit.' });
    const code = newCode(); if (!code) return c.send({ t: 'err', msg: 'Could not make a room. Try again.' });
    c.room = { code, host: c, guests: new Map(), nextId: 1, open: true, created: Date.now() }; c.role = 'host'; c.name = cleanName(m.name);
    rooms.set(code, c.room); c.send({ t: 'hosted', code });
    return;
  }
  if (m.t === 'join' && !c.room) {
    const room = rooms.get(String(m.code || '').toUpperCase().trim());
    if (!room) return c.send({ t: 'err', msg: 'No game with that code. Check the code with your host.' });
    if (!room.open) return c.send({ t: 'err', msg: 'That game already started. Ask the host to go back to the lobby.' });
    if (room.guests.size >= MAX_GUESTS) return c.send({ t: 'err', msg: 'That game is full (4 players).' });
    c.room = room; c.role = 'guest'; c.id = room.nextId++; c.name = cleanName(m.name); room.guests.set(c.id, c);
    c.send({ t: 'joined', id: c.id, code: room.code, host: room.host.name });
    room.host.send({ t: 'gjoin', id: c.id, name: c.name });
    return;
  }
  const room = c.room; if (!room) return;
  if (c.role === 'host') {
    if (m.t === 'open') { room.open = !!m.open; return; }
    if (m.t === 'kick') { const g = room.guests.get(m.id); if (g) { g.send({ t: 'err', msg: 'The host removed you from the game.' }); g.kill(); } return; }
    // Anything else from the host goes to one guest (to) or all guests.
    const to = m.to; delete m.to; const txt = JSON.stringify(m);
    if (to) { const g = room.guests.get(to); if (g) g.send(txt); }
    else for (const g of room.guests.values()) g.send(txt);
    return;
  }
  // Guests talk only to the host.
  m.from = c.id; room.host.send(m);
}

function leave(c) {
  const room = c.room; if (!room) return; c.room = null;
  if (c.role === 'host') {
    rooms.delete(room.code);
    for (const g of room.guests.values()) { g.room = null; g.send({ t: 'hostgone' }); g.kill(); }
  } else {
    room.guests.delete(c.id);
    if (room.host.open) room.host.send({ t: 'gleave', id: c.id });
  }
}

// Keep connections alive through cloud proxies, and drop dead ones.
setInterval(() => {
  for (const room of rooms.values()) for (const c of [room.host, ...room.guests.values()]) {
    if (!c.alive) { c.kill(); continue; }
    c.alive = false; c.frame(9, Buffer.alloc(0));
  }
}, 20000);

server.listen(PORT, () => console.log('Banana Slama server on port ' + PORT));
