require('dotenv').config();
const jwt = require('jsonwebtoken');

// The secret signs every token. Anyone who knows it can mint tokens, so it must
// come from the environment, never from the code, and it must be long.
const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 32) {
  throw new Error('JWT_SECRET must be set (at least 32 characters).');
}

const ROLES = ['rider', 'driver'];
const TOKEN_TTL = '1h';
const ID_PATTERN = /^[\w-]{1,64}$/;

// A token says two things: who you are (sub) and what you are (role).
function signToken(userId, role) {
  return jwt.sign({ role }, SECRET, { subject: userId, expiresIn: TOKEN_TTL, algorithm: 'HS256' });
}

// Throws if the signature is wrong, the token is expired, or the claims are odd.
// Pinning the algorithm stops "alg: none" and algorithm-swap tricks.
function verifyToken(token) {
  const payload = jwt.verify(token, SECRET, { algorithms: ['HS256'] });
  if (typeof payload.sub !== 'string' || !ROLES.includes(payload.role)) {
    throw new Error('Malformed token');
  }
  return { userId: payload.sub, role: payload.role };
}

// Express middleware. requireAuth() = any logged-in user,
// requireAuth('driver') = drivers only. On success it sets req.user.
function requireAuth(...allowedRoles) {
  return (req, res, next) => {
    const [scheme, token] = (req.get('Authorization') || '').split(' ');
    if (scheme !== 'Bearer' || !token) {
      return res.status(401).json({ error: 'Missing token' });
    }

    let user;
    try {
      user = verifyToken(token);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    if (allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
      return res.status(403).json({ error: 'Not allowed for this role' });
    }

    req.user = user;
    next();
  };
}

module.exports = { signToken, verifyToken, requireAuth, ROLES, ID_PATTERN };