const jwt = require('jsonwebtoken');

/**
 * Authenticates the Expedition Sales app (sale.expeditiongotours.com).
 *
 * The app mints a 60-second HS256 token per request, signed with
 * SALES_API_JWT_SECRET and carrying the signed-in staff member:
 *
 *   { iss: 'expedition-sales', sub: <firebase uid>, name, email, roles, iat, exp }
 *
 * A short expiry keeps a leaked token from being replayed, and the actor is
 * taken from the signed payload — never from a caller-supplied header. Fails
 * closed: if the secret is missing the route returns 503 rather than allowing
 * anonymous access.
 */
const ISSUER = 'expedition-sales';

function requireSalesActor(req, res, next) {
  if (process.env.SALES_API_ENABLED === 'false') {
    return res.status(503).json({ status: 'error', message: 'Sales API is disabled' });
  }

  const expected = process.env.SALES_API_JWT_SECRET;
  if (!expected) {
    return res.status(503).json({ status: 'error', message: 'Sales API is not configured' });
  }

  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    return res.status(401).json({ status: 'error', message: 'Unauthorized' });
  }

  let payload;
  try {
    payload = jwt.verify(token, expected, { algorithms: ['HS256'], issuer: ISSUER });
  } catch {
    return res.status(401).json({ status: 'error', message: 'Unauthorized' });
  }

  if (!payload || typeof payload.sub !== 'string' || !payload.sub) {
    return res.status(401).json({ status: 'error', message: 'Unauthorized' });
  }

  req.salesActor = {
    uid: payload.sub,
    name: typeof payload.name === 'string' ? payload.name : '',
    email: typeof payload.email === 'string' ? payload.email : '',
    roles: Array.isArray(payload.roles) ? payload.roles.filter((role) => typeof role === 'string') : [],
  };

  return next();
}

module.exports = { requireSalesActor, SALES_TOKEN_ISSUER: ISSUER };
