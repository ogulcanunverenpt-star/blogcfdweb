import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { ExpressPeerServer } from 'peer';
import { WebSocketServer } from 'ws';
import { db, dbPath } from './db.js';
import { verifyToken } from './auth.js';
import { createApiRouter, isMember } from './api.js';
import { createMatchEngine } from './game/match.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteRoot = path.resolve(here, '..');
const PORT = Number(process.env.PORT) || 4000;

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Railway / reverse proxy: needed for correct per-client rate limiting

const server = http.createServer(app);

const io = new SocketIOServer(server, {
  cors: { origin: process.env.CORS_ORIGIN || true, credentials: true },
  maxHttpBufferSize: 64 * 1024,
});

// PeerJS must not own the HTTP upgrade event: its default WebSocket server rejects
// upgrades for every other path, which would break Socket.IO's WebSocket transport.
const peerSocketServer = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (!req.url?.startsWith('/peerjs')) return;
  peerSocketServer.handleUpgrade(req, socket, head, (ws) => peerSocketServer.emit('connection', ws, req));
});
const peerServer = ExpressPeerServer(server, {
  path: '/',
  allow_discovery: false,
  createWebSocketServer: () => peerSocketServer,
});
app.use('/peerjs', peerServer);

app.use(express.json({ limit: '32kb' }));
app.get('/api/health', (req, res) => res.json({ ok: true, database: dbPath ? 'sqlite' : 'none' }));
app.get('/__env', async (req, res) => {
  let site = process.env.STARTUP_SITE || '';
  if (!site) {
    try {
      const text = await readFile(path.join(siteRoot, '.env'), 'utf8');
      const line = text.split(/\r?\n/).find(item => /^\s*STARTUP_SITE\s*=/.test(item));
      site = line ? line.replace(/^\s*STARTUP_SITE\s*=\s*/, '').trim().replace(/^['"]|['"]$/g, '') : '';
    } catch { site = ''; }
  }
  try { site = /^https?:$/.test(new URL(site).protocol) ? new URL(site).href : ''; } catch { site = ''; }
  res.set('Cache-Control', 'no-store').json({ STARTUP_SITE: site });
});
app.use('/api', createApiRouter(io));
app.use('/api', (req, res) => res.status(404).json({ error: 'Bulunamadı.' }));

// Static site: only expose the front-end folders, never source, env or the database.
const BLOCKED = /^\/(server|node_modules|scripts|tests|docs|\.git|\.env|database)/i;
app.use((req, res, next) => (BLOCKED.test(req.path) ? res.status(404).end() : next()));
app.use(express.static(siteRoot, { index: 'index.html', dotfiles: 'deny', extensions: ['html'] }));
// The RedShoe arena loads its 3D models from the site root; they live in the game build folder.
app.get(/^\/[^/]+\.glb$/, (req, res) => res.sendFile(path.basename(req.path), { root: path.join(siteRoot, 'game'), dotfiles: 'deny' }, (err) => { if (err && !res.headersSent) res.status(404).end(); }));

// ---------- Socket.IO ----------
// Sockets without a token are anonymous spectators (the RedShoe arena connects that way).
// A token that is present but invalid is rejected.
io.use((socket, next) => {
  const token = socket.handshake.auth?.token || '';
  if (!token) {
    socket.data.user = null;
    return next();
  }
  try {
    const payload = verifyToken(token);
    socket.data.user = { id: payload.sub, name: payload.name, guest: payload.guest };
    next();
  } catch {
    next(new Error('unauthorized'));
  }
});

const matchEngine = createMatchEngine(io);

io.on('connection', (socket) => {
  // RedShoe lobby, arena and game chat work for signed-in and anonymous sockets alike.
  matchEngine.handleSocket(socket);

  const user = socket.data.user;
  if (!user) return;
  socket.join(`user:${user.id}`);

  // Join the rooms for every conversation the user already belongs to.
  const rows = db.prepare('SELECT conversation_id FROM conversation_members WHERE user_id = ?').all(user.id);
  for (const r of rows) socket.join(`conv:${r.conversation_id}`);

  socket.on('conversation:join', (conversationId, ack) => {
    const ok = typeof conversationId === 'string' && isMember(conversationId, user.id);
    if (ok) socket.join(`conv:${conversationId}`);
    if (typeof ack === 'function') ack({ ok });
  });

  // Typing indicators are relayed without being stored.
  socket.on('typing', ({ conversationId, typing } = {}) => {
    if (typeof conversationId !== 'string' || !isMember(conversationId, user.id)) return;
    socket.to(`conv:${conversationId}`).emit('typing', { conversationId, userId: user.id, name: user.name, typing: !!typing });
  });

  // ----- Calls (signaling only; media flows peer-to-peer through PeerJS) -----
  socket.on('call:invite', ({ toUserId, peerId, kind } = {}, ack) => {
    if (typeof toUserId !== 'string' || typeof peerId !== 'string') return ack?.({ ok: false, error: 'Geçersiz istek.' });
    const callKind = kind === 'video' ? 'video' : 'audio';
    io.to(`user:${toUserId}`).emit('call:incoming', { fromUserId: user.id, fromName: user.name, peerId, kind: callKind });
    ack?.({ ok: true });
  });

  socket.on('call:decline', ({ toUserId } = {}) => {
    if (typeof toUserId === 'string') io.to(`user:${toUserId}`).emit('call:declined', { fromUserId: user.id });
  });

  socket.on('call:end', ({ toUserId } = {}) => {
    if (typeof toUserId === 'string') io.to(`user:${toUserId}`).emit('call:ended', { fromUserId: user.id });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`RedShoe server listening on http://localhost:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
