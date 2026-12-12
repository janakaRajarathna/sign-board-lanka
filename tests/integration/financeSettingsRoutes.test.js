'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const session = require('express-session');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
const sessionConfigPath = path.resolve(__dirname, '../../src/config/session.js');
const authServicePath = path.resolve(__dirname, '../../src/services/authService.js');
const appPath = path.resolve(__dirname, '../../src/app.js');

const originalDbCache = require.cache[databaseConfigPath];
const originalSessionCache = require.cache[sessionConfigPath];
const originalAuthServiceCache = require.cache[authServicePath];
const originalAppCache = require.cache[appPath];

let mockDbQueryHandler = async () => ({ rows: [] });

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockDbQueryHandler(...args),
    connect: async () => ({
      query: async (...args) => mockDbQueryHandler(...args),
      release: () => {},
    }),
  },
};

require.cache[sessionConfigPath] = {
  id: sessionConfigPath,
  filename: sessionConfigPath,
  loaded: true,
  exports: session({
    secret: 'finance_settings_integration_test_secret_32',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: false, maxAge: 30 * 60 * 1000 },
  }),
};

require.cache[authServicePath] = {
  id: authServicePath,
  filename: authServicePath,
  loaded: true,
  exports: {
    login: async (email) => {
      if (email === 'owner@test.local') return { success: true, user: { userId: '1', fullName: 'Owner', role: 'OWNER' } };
      if (email === 'pm@test.local') return { success: true, user: { userId: '2', fullName: 'PM', role: 'PROJECT_MANAGER' } };
      if (email === 'accounts@test.local') return { success: true, user: { userId: '3', fullName: 'Accounts', role: 'ACCOUNTS' } };
      return { success: false, statusCode: 401, message: 'Invalid credentials' };
    },
  },
};

delete require.cache[appPath];
const app = require('../../src/app');

function sendRequest(server, { method = 'GET', path: reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function loginAs(server, email) {
  const loginPage = await sendRequest(server, { method: 'GET', path: '/login', headers: { Accept: 'text/html' } });
  const cookie = loginPage.headers['set-cookie'][0].split(';')[0];
  const csrfMatch = /name="_csrf" value="([0-9a-f]{64})"/.exec(loginPage.text);
  const csrf = csrfMatch[1];

  const form = new URLSearchParams({ _csrf: csrf, email, password: 'pw' }).toString();
  const postLogin = await sendRequest(server, {
    method: 'POST',
    path: '/login',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(form),
      Accept: 'text/html',
    },
    body: form,
  });
  const sessionCookie = postLogin.headers['set-cookie'] ? postLogin.headers['set-cookie'][0].split(';')[0] : cookie;
  return { cookie: sessionCookie };
}

describe('Finance Settings Routes Integration', () => {
  let server;

  before((_, done) => {
    server = app.listen(0, '127.0.0.1', done);
  });

  after((_, done) => {
    if (originalDbCache) require.cache[databaseConfigPath] = originalDbCache;
    if (originalSessionCache) require.cache[sessionConfigPath] = originalSessionCache;
    if (originalAuthServiceCache) require.cache[authServicePath] = originalAuthServiceCache;
    if (originalAppCache) require.cache[appPath] = originalAppCache;
    server.close(done);
  });

  beforeEach(() => {
    mockDbQueryHandler = async (sql) => {
      if (sql.includes('COUNT(*)')) {
        return { rows: [{ total_count: 0 }] };
      }
      return { rows: [] };
    };
  });

  it('redirects unauthenticated HTML requests to /login and returns 401 for JSON', async () => {
    const htmlRes = await sendRequest(server, {
      method: 'GET',
      path: '/finance/settings',
      headers: { Accept: 'text/html' },
    });
    assert.strictEqual(htmlRes.statusCode, 302);
    assert.strictEqual(htmlRes.headers.location, '/login');

    const jsonRes = await sendRequest(server, {
      method: 'GET',
      path: '/finance/settings',
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(jsonRes.statusCode, 401);
  });

  it('blocks PROJECT_MANAGER from GET and POST /finance/settings with 403', async () => {
    const { cookie } = await loginAs(server, 'pm@test.local');

    const getRes = await sendRequest(server, {
      method: 'GET',
      path: '/finance/settings',
      headers: { Cookie: cookie, Accept: 'text/html' },
    });
    assert.strictEqual(getRes.statusCode, 403);

    const postRes = await sendRequest(server, {
      method: 'POST',
      path: '/finance/settings',
      headers: { Cookie: cookie, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ currencyCode: 'LKR' }),
    });
    assert.strictEqual(postRes.statusCode, 403);
  });

  it('allows ACCOUNTS to GET /finance/settings (read-only) but blocks POST with 403', async () => {
    const { cookie } = await loginAs(server, 'accounts@test.local');

    const getRes = await sendRequest(server, {
      method: 'GET',
      path: '/finance/settings',
      headers: { Cookie: cookie, Accept: 'text/html' },
    });
    assert.strictEqual(getRes.statusCode, 200);
    assert.ok(getRes.text.includes('Read-Only (Owner Managed)'));
    assert.ok(!getRes.text.includes('action="/finance/settings"'));

    // Fetch a valid CSRF token from dashboard so we hit requireRole('OWNER') rather than CSRF
    const dashRes = await sendRequest(server, {
      method: 'GET',
      path: '/finance/settings',
      headers: { Cookie: cookie, Accept: 'text/html' },
    });
    const csrfMatch = /name="_csrf" value="([0-9a-f]{64})"/.exec(dashRes.text);
    const csrf = csrfMatch[1];

    const form = new URLSearchParams({
      _csrf: csrf,
      currencyCode: 'LKR',
      dateFormat: 'DD/MM/YYYY',
      paymentMethods: 'CASH',
    }).toString();

    const postRes = await sendRequest(server, {
      method: 'POST',
      path: '/finance/settings',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(form),
        Accept: 'text/html',
      },
      body: form,
    });
    assert.strictEqual(postRes.statusCode, 403);
  });

  it('enforces CSRF on POST /finance/settings and allows valid OWNER save', async () => {
    const { cookie } = await loginAs(server, 'owner@test.local');

    const getRes = await sendRequest(server, {
      method: 'GET',
      path: '/finance/settings',
      headers: { Cookie: cookie, Accept: 'text/html' },
    });
    assert.strictEqual(getRes.statusCode, 200);
    assert.ok(getRes.text.includes('Save Finance Settings'));

    const csrfMatch = /name="_csrf" value="([0-9a-f]{64})"/.exec(getRes.text);
    const csrf = csrfMatch[1];

    // Missing CSRF should fail with 403
    const noCsrfForm = new URLSearchParams({
      currencyCode: 'LKR',
      dateFormat: 'DD/MM/YYYY',
      paymentMethods: 'CASH',
    }).toString();
    const noCsrfRes = await sendRequest(server, {
      method: 'POST',
      path: '/finance/settings',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(noCsrfForm),
        Accept: 'text/html',
      },
      body: noCsrfForm,
    });
    assert.strictEqual(noCsrfRes.statusCode, 403);

    // Valid CSRF saves settings and redirects
    mockDbQueryHandler = async (sql) => {
      if (sql.includes('INSERT INTO public.finance_settings')) {
        return {
          rows: [
            {
              settings_id: 1,
              tax_enabled: false,
              tax_name: null,
              tax_rate: null,
              tax_effective_from: null,
              currency_code: 'LKR',
              date_format: 'DD/MM/YYYY',
              payment_terms: null,
              payment_methods: ['CASH'],
              updated_by: 1,
              updated_at: '2026-12-09T10:00:00Z',
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO public.finance_audit_history')) {
        return { rows: [{ audit_id: 1 }] };
      }
      return { rows: [] };
    };

    const validForm = new URLSearchParams({
      _csrf: csrf,
      currencyCode: 'LKR',
      dateFormat: 'DD/MM/YYYY',
      paymentMethods: 'CASH',
    }).toString();

    const saveRes = await sendRequest(server, {
      method: 'POST',
      path: '/finance/settings',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(validForm),
        Accept: 'text/html',
      },
      body: validForm,
    });
    assert.strictEqual(saveRes.statusCode, 302);
    assert.strictEqual(saveRes.headers.location, '/finance/settings');
  });
});
