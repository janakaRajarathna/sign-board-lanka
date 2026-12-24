'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const session = require('express-session');
const {
  publicApprovalSecurityHeaders,
  publicDesignFileSecurityHeaders,
  documentPreviewSecurityHeaders,
} = require('../../src/middleware/securityHeaders');
const { csrfProtection } = require('../../src/middleware/csrfProtection');

function loadIsolatedApp() {
  const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
  const sessionConfigPath = path.resolve(__dirname, '../../src/config/session.js');
  const appPath = path.resolve(__dirname, '../../src/app.js');

  const saved = {
    db: require.cache[databaseConfigPath],
    session: require.cache[sessionConfigPath],
    app: require.cache[appPath],
  };

  require.cache[databaseConfigPath] = {
    id: databaseConfigPath,
    filename: databaseConfigPath,
    loaded: true,
    exports: {
      query: async () => ({ rows: [] }),
      connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
    },
  };
  require.cache[sessionConfigPath] = {
    id: sessionConfigPath,
    filename: sessionConfigPath,
    loaded: true,
    exports: session({ secret: 'test-secret', resave: false, saveUninitialized: false }),
  };
  delete require.cache[appPath];
  const app = require(appPath);

  return {
    app,
    restore() {
      for (const [k, p] of [['db', databaseConfigPath], ['session', sessionConfigPath], ['app', appPath]]) {
        if (saved[k]) require.cache[p] = saved[k];
        else delete require.cache[p];
      }
    },
  };
}

function createMockRes() {
  const headers = {};
  let statusCode = 200;
  let body = null;
  return {
    headers,
    get statusCode() { return statusCode; },
    get body() { return body; },
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    status(code) { statusCode = code; return this; },
    type() { return this; },
    send(payload) { body = payload; return this; },
    json(payload) { body = payload; return this; },
  };
}

describe('Phase 3 & 4 security middleware', () => {
  it('sets no-store, no-referrer, noindex/nofollow, and strict zero-third-party CSP on public approval routes', () => {
    const res = createMockRes();
    let nextCalled = false;
    publicApprovalSecurityHeaders({}, res, () => { nextCalled = true; });

    assert.equal(nextCalled, true);
    assert.ok(res.getHeader('cache-control').includes('no-store'));
    assert.equal(res.getHeader('referrer-policy'), 'no-referrer');
    assert.ok(res.getHeader('x-robots-tag').includes('noindex'));
    assert.ok(res.getHeader('x-robots-tag').includes('nofollow'));
    assert.equal(res.getHeader('x-content-type-options'), 'nosniff');
    assert.equal(res.getHeader('x-frame-options'), 'DENY');
    const csp = res.getHeader('content-security-policy');
    assert.ok(csp.includes("default-src 'none'"));
    assert.ok(csp.includes("script-src 'none'"));
    assert.ok(csp.includes("connect-src 'none'"));
    assert.ok(!csp.includes('https://'));
  });

  it('sets strict security headers on document preview and PDF routes', () => {
    const res = createMockRes();
    let nextCalled = false;
    documentPreviewSecurityHeaders({}, res, () => { nextCalled = true; });

    assert.equal(nextCalled, true);
    assert.ok(res.getHeader('cache-control').includes('no-store'));
    assert.equal(res.getHeader('referrer-policy'), 'no-referrer');
    assert.ok(res.getHeader('x-robots-tag').includes('noindex'));
    assert.ok(res.getHeader('content-security-policy').includes("script-src 'none'"));
  });

  it('enforces global CSRF protection on public POST without valid token', () => {
    const req = {
      method: 'POST',
      path: `/approve/${'a'.repeat(64)}/decision`,
      session: { csrfToken: 'b'.repeat(64) },
      body: { _csrf: 'c'.repeat(64) },
      is: () => false,
      get: () => undefined,
      accepts: () => 'html',
    };
    const res = createMockRes();
    let nextCalled = false;
    csrfProtection(req, res, () => { nextCalled = true; });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
  });

  it('allows same-origin iframe embedding on /approve/:token/design-file while blocking cross-origin embedding', () => {
    const res = createMockRes();
    let nextCalled = false;
    publicDesignFileSecurityHeaders({}, res, () => { nextCalled = true; });

    assert.equal(nextCalled, true);
    assert.ok(res.getHeader('cache-control').includes('no-store'));
    assert.equal(res.getHeader('referrer-policy'), 'no-referrer');
    assert.ok(res.getHeader('x-robots-tag').includes('noindex'));
    assert.ok(res.getHeader('x-robots-tag').includes('nofollow'));
    assert.ok(res.getHeader('x-robots-tag').includes('noarchive'));
    assert.equal(res.getHeader('x-content-type-options'), 'nosniff');
    assert.equal(res.getHeader('x-frame-options'), 'SAMEORIGIN');

    const csp = res.getHeader('content-security-policy');
    assert.ok(csp.includes("frame-ancestors 'self'"));
    assert.ok(!csp.includes("frame-ancestors 'none'"));
    assert.ok(csp.includes("default-src 'none'"));
    assert.ok(csp.includes("script-src 'none'"));
  });

  it('mounts publicDesignFileSecurityHeaders on GET /approve/:token/design-file in Express app', async () => {
    const { app, restore } = loadIsolatedApp();
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const { port } = server.address();
      const token = 'a'.repeat(64);
      const res = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/approve/${token}/design-file`, (r) => {
          r.resume();
          r.on('end', () => resolve({ statusCode: r.statusCode, headers: r.headers }));
        }).on('error', reject);
      });

      assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN');
      assert.ok(res.headers['content-security-policy'].includes("frame-ancestors 'self'"));
      assert.ok(!res.headers['content-security-policy'].includes("frame-ancestors 'none'"));
      assert.ok(res.headers['cache-control'].includes('no-store'));
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['referrer-policy'], 'no-referrer');
      assert.ok(res.headers['x-robots-tag'].includes('noindex'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
      restore();
    }
  });
});
