import express from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { v4 as uuid } from 'uuid';
import { db } from './db.js';
import { requireAuth, signToken } from './auth.js';

const limited = (windowMs, max, message) =>
  rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: message },
  });

const authLimiter = limited(15 * 60 * 1000, 20, 'Çok fazla giriş denemesi. Biraz sonra tekrar deneyin.');
const searchLimiter = limited(60 * 1000, 60, 'Çok fazla arama. Biraz bekleyin.');
const messageLimiter = limited(60 * 1000, 120, 'Çok hızlı mesaj gönderiyorsunuz. Biraz bekleyin.');

const parseKey = (s) => {
  try { return s ? JSON.parse(s) : null; } catch { return null; }
};

const publicUser = (u) => ({ id: u.id, name: u.display_name, guest: !!u.is_guest, publicKey: parseKey(u.public_key) });

const findUserById = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);

function isMember(conversationId, userId) {
  return !!db
    .prepare('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?')
    .get(conversationId, userId);
}

function membersOf(conversationId) {
  return db
    .prepare(
      `SELECT u.id, u.display_name, u.is_guest, u.public_key FROM conversation_members m
       JOIN users u ON u.id = m.user_id WHERE m.conversation_id = ?`
    )
    .all(conversationId)
    .map(publicUser);
}

/* wrappedKey is this viewer's copy of the conversation key; the server never holds the raw key. */
function conversationView(conv, viewerId) {
  const mine = db
    .prepare('SELECT wrapped_key FROM conversation_members WHERE conversation_id = ? AND user_id = ?')
    .get(conv.id, viewerId);
  return {
    id: conv.id,
    type: conv.type,
    title: conv.title,
    createdAt: conv.created_at,
    createdBy: conv.created_by,
    members: membersOf(conv.id),
    wrappedKey: mine?.wrapped_key || null,
  };
}

export function createApiRouter(io) {
  const router = express.Router();

  // ---------- Auth ----------
  router.post('/auth/register', authLimiter, async (req, res) => {
    const { name = '', email = '', password = '', password2 = '' } = req.body || {};
    const cleanName = String(name).trim();
    const cleanEmail = String(email).trim().toLowerCase();
    if (cleanName.length < 2 || cleanName.length > 20) return res.status(400).json({ error: 'İsim 2-20 karakter olmalı.' });
    if (!/^\S+@\S+\.\S+$/.test(cleanEmail)) return res.status(400).json({ error: 'Geçerli bir e-posta girin.' });
    if (String(password).length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı.' });
    if (password !== password2) return res.status(400).json({ error: 'Şifreler eşleşmiyor.' });
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(cleanEmail)) {
      return res.status(409).json({ error: 'Bu e-posta zaten kayıtlı.' });
    }
    const user = {
      id: uuid(),
      display_name: cleanName,
      email: cleanEmail,
      password_hash: await bcrypt.hash(String(password), 10),
      is_guest: 0,
    };
    db.prepare('INSERT INTO users (id, email, password_hash, display_name, is_guest) VALUES (?, ?, ?, ?, ?)').run(
      user.id, user.email, user.password_hash, user.display_name, user.is_guest
    );
    res.status(201).json({ token: signToken(user), user: publicUser(user) });
  });

  router.post('/auth/login', authLimiter, async (req, res) => {
    const { email = '', password = '' } = req.body || {};
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).trim().toLowerCase());
    if (!user || !user.password_hash || !(await bcrypt.compare(String(password), user.password_hash))) {
      return res.status(401).json({ error: 'E-posta veya şifre hatalı.' });
    }
    res.json({ token: signToken(user), user: publicUser(user) });
  });

  // Guest access: creates a lightweight account so messaging still works.
  router.post('/auth/guest', authLimiter, (req, res) => {
    const requested = String((req.body && req.body.name) || '').trim();
    const name = (requested.length >= 2 ? requested : `Misafir${Math.floor(1000 + Math.random() * 9000)}`).slice(0, 20);
    const user = { id: uuid(), display_name: name, is_guest: 1 };
    db.prepare('INSERT INTO users (id, display_name, is_guest) VALUES (?, ?, 1)').run(user.id, user.display_name);
    res.status(201).json({ token: signToken(user), user: publicUser(user) });
  });

  router.get('/auth/me', requireAuth, (req, res) => {
    const user = findUserById(req.user.id);
    if (!user) return res.status(401).json({ error: 'Kullanıcı bulunamadı.' });
    res.json({ user: publicUser(user) });
  });

  // Each device publishes its ECDH public key; conversation keys are wrapped to it.
  router.put('/auth/public-key', requireAuth, (req, res) => {
    const k = req.body && req.body.publicKey;
    if (!k || k.kty !== 'EC' || k.crv !== 'P-256' || typeof k.x !== 'string' || typeof k.y !== 'string') {
      return res.status(400).json({ error: 'Geçersiz anahtar.' });
    }
    db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(
      JSON.stringify({ kty: 'EC', crv: 'P-256', x: k.x, y: k.y }), req.user.id
    );
    res.json({ user: publicUser(findUserById(req.user.id)) });
  });

  // ---------- Users ----------
  router.get('/users/search', requireAuth, searchLimiter, (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ users: [] });
    const rows = db
      .prepare(
        `SELECT id, display_name, is_guest, public_key FROM users
         WHERE is_guest = 0 AND id != ? AND display_name LIKE ? ESCAPE '\\' LIMIT 20`
      )
      .all(req.user.id, `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
    res.json({ users: rows.map(publicUser) });
  });

  // ---------- Conversations ----------
  router.get('/conversations', requireAuth, (req, res) => {
    const rows = db
      .prepare(
        `SELECT c.* FROM conversations c
         JOIN conversation_members m ON m.conversation_id = c.id
         WHERE m.user_id = ? ORDER BY c.created_at DESC`
      )
      .all(req.user.id);
    res.json({ conversations: rows.map((c) => conversationView(c, req.user.id)) });
  });

  router.post('/conversations', requireAuth, (req, res) => {
    const { type = 'dm', memberIds = [], title = '', keys = {} } = req.body || {};
    const others = [...new Set((Array.isArray(memberIds) ? memberIds : []).map(String))].filter((id) => id !== req.user.id);
    if (!others.length) return res.status(400).json({ error: 'En az bir kişi seçin.' });
    const existing = others.map(findUserById);
    if (existing.some((u) => !u || u.is_guest)) return res.status(400).json({ error: 'Geçersiz kullanıcı.' });

    if (type === 'dm') {
      if (others.length !== 1) return res.status(400).json({ error: 'Birebir sohbet tek kişi içerir.' });
      // Reuse an existing 1:1 conversation between the two users.
      const found = db
        .prepare(
          `SELECT c.* FROM conversations c
           WHERE c.type = 'dm'
             AND (SELECT COUNT(*) FROM conversation_members WHERE conversation_id = c.id) = 2
             AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = c.id AND user_id = ?)
             AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = c.id AND user_id = ?)`
        )
        .get(req.user.id, others[0]);
      if (found) return res.json({ conversation: conversationView(found, req.user.id), created: false });
    } else if (type !== 'group') {
      return res.status(400).json({ error: 'Geçersiz sohbet türü.' });
    }

    const everyone = [req.user.id, ...others];
    if (everyone.some((uid) => typeof keys[uid] !== 'string' || keys[uid].length > 512)) {
      return res.status(400).json({ error: 'Tüm katılımcılar için anahtar gerekli.' });
    }

    const id = uuid();
    const cleanTitle = type === 'group' ? String(title).trim().slice(0, 40) || 'Grup' : null;
    db.exec('BEGIN');
    try {
      db.prepare('INSERT INTO conversations (id, type, title, created_by) VALUES (?, ?, ?, ?)').run(id, type, cleanTitle, req.user.id);
      for (const uid of everyone) {
        db.prepare('INSERT INTO conversation_members (conversation_id, user_id, wrapped_key) VALUES (?, ?, ?)').run(id, uid, keys[uid]);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    const row = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    for (const uid of everyone) io.to(`user:${uid}`).emit('conversation:new', conversationView(row, uid));
    res.status(201).json({ conversation: conversationView(row, req.user.id), created: true });
  });

  router.get('/conversations/:id/messages', requireAuth, (req, res) => {

    if (!isMember(req.params.id, req.user.id)) return res.status(404).json({ error: 'Sohbet bulunamadı.' });
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const rows = db
      .prepare(
        `SELECT id, conversation_id, sender_id, ciphertext, created_at FROM messages
         WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
      )
      .all(req.params.id, limit);
    res.json({ messages: rows.reverse().map(messageView) });
  });

  router.post('/conversations/:id/messages', requireAuth, messageLimiter, (req, res) => {
    const convId = req.params.id;
    if (!isMember(convId, req.user.id)) return res.status(404).json({ error: 'Sohbet bulunamadı.' });
    const ciphertext = String((req.body && req.body.ciphertext) || '');
    if (!ciphertext || ciphertext.length > 8192) return res.status(400).json({ error: 'Mesaj geçersiz.' });
    const msg = { id: uuid(), conversation_id: convId, sender_id: req.user.id, ciphertext, created_at: new Date().toISOString() };
    db.prepare('INSERT INTO messages (id, conversation_id, sender_id, ciphertext, created_at) VALUES (?, ?, ?, ?, ?)').run(
      msg.id, msg.conversation_id, msg.sender_id, msg.ciphertext, msg.created_at
    );
    const view = messageView(msg);
    io.to(`conv:${convId}`).emit('message:new', view);
    res.status(201).json({ message: view });
  });

  return router;
}

function messageView(m) {
  return {
    id: m.id,
    conversationId: m.conversation_id,
    senderId: m.sender_id,
    ciphertext: m.ciphertext,
    createdAt: m.created_at,
  };
}

export { isMember, findUserById, publicUser };
