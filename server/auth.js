import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';

const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const JWT_TTL = process.env.JWT_TTL || '7d';

if (!process.env.JWT_SECRET) {
  console.warn('[auth] JWT_SECRET is not set; using a random secret (sessions reset on restart).');
}

export function signToken(user) {
  return jwt.sign({ sub: user.id, name: user.display_name, guest: !!user.is_guest }, JWT_SECRET, {
    expiresIn: JWT_TTL,
  });
}

export function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET); // throws on invalid/expired tokens
}

export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Giriş gerekli.' });
  try {
    const payload = verifyToken(token);
    req.user = { id: payload.sub, name: payload.name, guest: payload.guest };
    next();
  } catch {
    res.status(401).json({ error: 'Oturum geçersiz veya süresi dolmuş.' });
  }
}
