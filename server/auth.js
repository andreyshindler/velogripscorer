'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { db } = require('./db');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
// The site renews a sign-in as it is used (POST /auth/renew), so this is how
// long someone can stay away and still be signed in.
const TOKEN_TTL = '30d';

// A sign-in that renews itself would outlive a lost phone, so it carries a mark
// of the password it was made with: changing the password ends all the others.
const passwordMark = (user) => (user.password_hash
  ? crypto.createHash('sha256').update(`${JWT_SECRET}|${user.password_hash}`).digest('hex').slice(0, 12) : undefined);

function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role, pw: passwordMark(user) }, JWT_SECRET, { expiresIn: TOKEN_TTL });
}

// Populates req.user when a valid Bearer token is present; never rejects.
function optionalAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
      // One from before the mark existed has none; it runs out within its 7 days.
      const current = !payload.pw || (user && payload.pw === passwordMark(user));
      if (user && !user.is_banned && current) req.user = user;
    } catch {
      /* invalid token -> treated as anonymous */
    }
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'authentication required' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'authentication required' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  next();
}

// Simple in-memory fixed-window rate limiter (anti-fraud requirement 3.4).
function rateLimit({ windowMs = 60_000, max = 60 } = {}) {
  if (process.env.DISABLE_RATE_LIMIT) return (_req, _res, next) => next();
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const key = req.user ? `u${req.user.id}` : req.ip;
    const n = (hits.get(key) || 0) + 1;
    hits.set(key, n);
    if (n > max) return res.status(429).json({ error: 'rate limit exceeded, slow down' });
    next();
  };
}

module.exports = { signToken, optionalAuth, requireAuth, requireAdmin, rateLimit, JWT_SECRET };
