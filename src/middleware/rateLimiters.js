'use strict';

const crypto = require('crypto');
const rateLimit = require('express-rate-limit');

/**
 * Rate-limit storage note:
 * This deployment is currently single-instance (no Redis/shared store configured).
 * express-rate-limit's default MemoryStore is appropriate for single-instance use.
 * Before scaling horizontally to multiple Node.js instances behind a load balancer,
 * configure a shared external store (e.g., Redis or PostgreSQL).
 */

function hashAuditIp(rawIp) {
  const ip = typeof rawIp === 'string' && rawIp.trim() !== '' ? rawIp.trim() : 'unknown';
  const secret =
    (typeof process.env.AUDIT_IP_HMAC_SECRET === 'string' && process.env.AUDIT_IP_HMAC_SECRET.trim()) ||
    (typeof process.env.SESSION_SECRET === 'string' && process.env.SESSION_SECRET.trim()) ||
    '';

  if (!secret) {
    return null;
  }

  return crypto
    .createHmac('sha256', secret)
    .update(`sbl-ip-audit-v1:${ip}`)
    .digest('hex');
}

function getClientIp(req) {
  return (req && (req.ip || (req.socket && req.socket.remoteAddress))) || 'unknown';
}

const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: 'Too many login attempts. Please try again later.',
  handler(_req, res, _next, options) {
    res.status(options.statusCode);
    if (typeof _req.accepts === 'function' && !_req.accepts('html')) {
      return res.json({ error: options.message });
    }
    return res.type('html').send('Too many login attempts. Please try again later.');
  },
});

const publicApprovalGetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler(req, res) {
    res.status(429);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (typeof req.accepts === 'function' && !req.accepts('html')) {
      return res.json({ error: 'Too many requests. Please try again later.' });
    }
    return res.render('public/approval-error', {
      statusCode: 429,
      title: 'Too Many Requests',
      message: 'Too many requests were received. Please wait a few minutes and try again.',
    });
  },
});

const publicApprovalPostLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler(req, res) {
    res.status(429);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (typeof req.accepts === 'function' && !req.accepts('html')) {
      return res.json({ error: 'Too many decision attempts. Please try again later.' });
    }
    return res.render('public/approval-error', {
      statusCode: 429,
      title: 'Too Many Requests',
      message: 'Too many submission attempts were received. Please wait a few minutes and try again.',
    });
  },
});

module.exports = {
  hashAuditIp,
  getClientIp,
  loginRateLimiter,
  publicApprovalGetLimiter,
  publicApprovalPostLimiter,
};
