const path = require('path');
const express = require('express');

const sessionMiddleware = require('./config/session');
const { baseSecurityHeaders } = require('./middleware/securityHeaders');
const {
  loginRateLimiter,
  publicApprovalGetLimiter,
  publicApprovalPostLimiter,
} = require('./middleware/rateLimiters');
const { csrfProtection } = require('./middleware/csrfProtection');
const routes = require('./routes');
const notFoundHandler = require('./middleware/notFound');
const errorHandler = require('./middleware/errorHandler');

const app = express();

app.disable('x-powered-by');

// Do not assume reverse-proxy topology; only enable trust proxy when explicitly configured.
if (typeof process.env.TRUST_PROXY === 'string' && process.env.TRUST_PROXY.trim() !== '') {
  const rawTrustProxy = process.env.TRUST_PROXY.trim();
  if (/^\d+$/.test(rawTrustProxy)) {
    app.set('trust proxy', Number(rawTrustProxy));
  } else if (rawTrustProxy.toLowerCase() === 'true') {
    app.set('trust proxy', true);
  }
}

app.use(baseSecurityHeaders);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));

// Rate limit login and public approval routes BEFORE session store and CSRF processing.
app.post('/login', loginRateLimiter);
app.get('/approve/:token', publicApprovalGetLimiter);
app.get('/approve/:token/design-file', publicApprovalGetLimiter);
app.post('/approve/:token/decision', publicApprovalPostLimiter);
app.get('/track/:token', publicApprovalGetLimiter);

app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

app.use(express.static(path.join(__dirname, '..', 'public')));

app.use(sessionMiddleware);

app.use(csrfProtection);

app.use(routes);

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
