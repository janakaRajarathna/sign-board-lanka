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

let mockDbQuery = async () => ({ rows: [] });

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockDbQuery(...args),
    connect: async () => ({
      query: async (...args) => mockDbQuery(...args),
      release: () => {},
    }),
  },
};

require.cache[sessionConfigPath] = {
  id: sessionConfigPath,
  filename: sessionConfigPath,
  loaded: true,
  exports: session({
    secret: 'quotation_routes_test_secret_32_chars',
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
      return { success: false, statusCode: 401, message: 'Invalid' };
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
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function loginAs(server, email) {
  const loginPage = await sendRequest(server, { method: 'GET', path: '/login', headers: { Accept: 'text/html' } });
  const cookie = loginPage.headers['set-cookie'][0].split(';')[0];
  const csrf = /name="_csrf" value="([0-9a-f]{64})"/.exec(loginPage.text)[1];
  const form = new URLSearchParams({ _csrf: csrf, email, password: 'pw' }).toString();
  const postLogin = await sendRequest(server, {
    method: 'POST',
    path: '/login',
    headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form), Accept: 'text/html' },
    body: form,
  });
  return { cookie: postLogin.headers['set-cookie'] ? postLogin.headers['set-cookie'][0].split(';')[0] : cookie };
}

describe('Quotation Routes Integration', () => {
  let server;

  before((_, done) => { server = app.listen(0, '127.0.0.1', done); });
  after((_, done) => {
    if (originalDbCache) require.cache[databaseConfigPath] = originalDbCache;
    if (originalSessionCache) require.cache[sessionConfigPath] = originalSessionCache;
    if (originalAuthServiceCache) require.cache[authServicePath] = originalAuthServiceCache;
    if (originalAppCache) require.cache[appPath] = originalAppCache;
    server.close(done);
  });

  beforeEach(() => {
    mockDbQuery = async (sql) => {
      if (sql.includes('COUNT(*)::int AS total_count')) return { rows: [{ total_count: 0 }] };
      if (sql.includes('FROM public.quotations') && sql.includes('FOR UPDATE')) {
        return { rows: [{ quotation_id: 10, project_id: 2, version_number: 1, quotation_status: 'PENDING' }] };
      }
      if (sql.includes('INSERT INTO public.finance_audit_history')) return { rows: [{ audit_id: 1 }] };
      return { rows: [] };
    };
  });

  it('redirects unauthenticated HTML to /login and blocks PROJECT_MANAGER with 403', async () => {
    const unauth = await sendRequest(server, { method: 'GET', path: '/quotations', headers: { Accept: 'text/html' } });
    assert.strictEqual(unauth.statusCode, 302);
    assert.strictEqual(unauth.headers.location, '/login');

    const { cookie: pmCookie } = await loginAs(server, 'pm@test.local');
    const pmGet = await sendRequest(server, { method: 'GET', path: '/quotations', headers: { Cookie: pmCookie, Accept: 'text/html' } });
    assert.strictEqual(pmGet.statusCode, 403);
  });

  it('allows ACCOUNTS to view /quotations but blocks OWNER-only /approve with 403 and enforces CSRF', async () => {
    const { cookie: accCookie } = await loginAs(server, 'accounts@test.local');
    const accGet = await sendRequest(server, { method: 'GET', path: '/quotations', headers: { Cookie: accCookie, Accept: 'text/html' } });
    assert.strictEqual(accGet.statusCode, 200);
    const csrf = /name="_csrf" value="([0-9a-f]{64})"/.exec(accGet.text)[1];

    const noCsrf = await sendRequest(server, {
      method: 'POST', path: '/quotations/10/submit',
      headers: { Cookie: accCookie, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
      body: '',
    });
    assert.strictEqual(noCsrf.statusCode, 403);

    const accApprove = await sendRequest(server, {
      method: 'POST', path: '/quotations/10/approve',
      headers: { Cookie: accCookie, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
      body: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.strictEqual(accApprove.statusCode, 403);
  });

  it('allows OWNER to approve a PENDING quotation with valid CSRF', async () => {
    const { cookie: ownerCookie } = await loginAs(server, 'owner@test.local');
    const ownerGet = await sendRequest(server, { method: 'GET', path: '/quotations', headers: { Cookie: ownerCookie, Accept: 'text/html' } });
    const csrf = /name="_csrf" value="([0-9a-f]{64})"/.exec(ownerGet.text)[1];

    const res = await sendRequest(server, {
      method: 'POST', path: '/quotations/10/approve',
      headers: { Cookie: ownerCookie, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
      body: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.strictEqual(res.statusCode, 302);
    assert.strictEqual(res.headers.location, '/quotations/10');
  });

  it('enforces auth, RBAC, CSRF, and server-controlled actor/timestamp on customer decision routes', async () => {
    const unauth = await sendRequest(server, {
      method: 'POST', path: '/quotations/10/accept',
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(unauth.statusCode, 403); // CSRF blocks unauthenticated POST without session

    const { cookie: pmCookie } = await loginAs(server, 'pm@test.local');
    const pmRes = await sendRequest(server, {
      method: 'POST', path: '/quotations/10/accept',
      headers: { Cookie: pmCookie, Accept: 'application/json' },
    });
    assert.strictEqual(pmRes.statusCode, 403);

    const { cookie: accCookie } = await loginAs(server, 'accounts@test.local');
    const accGet = await sendRequest(server, { method: 'GET', path: '/quotations', headers: { Cookie: accCookie, Accept: 'text/html' } });
    const csrf = /name="_csrf" value="([0-9a-f]{64})"/.exec(accGet.text)[1];

    // Missing metadata rejected with 400
    const badAccept = await sendRequest(server, {
      method: 'POST', path: '/quotations/10/accept',
      headers: { Cookie: accCookie, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.strictEqual(badAccept.statusCode, 400);

    // Missing rejection reason rejected with 400
    const badReject = await sendRequest(server, {
      method: 'POST', path: '/quotations/10/reject',
      headers: { Cookie: accCookie, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        _csrf: csrf,
        customerDecisionSource: 'EMAIL',
        customerDecisionReceivedAt: '2026-12-10T14:30',
      }).toString(),
    });
    assert.strictEqual(badReject.statusCode, 400);

    // Valid accept ignores spoofed recorded_by / recorded_at
    mockDbQuery = async (sql) => {
      if (sql.includes('FROM public.quotations') && sql.includes('FOR UPDATE')) {
        return { rows: [{ quotation_id: 10, project_id: 2, version_number: 1, quotation_status: 'SENT' }] };
      }
      if (sql.includes('FROM public.projects p')) {
        return { rows: [{ project_id: 2, project_status: 'ACTIVE', stage_order: 4 }] };
      }
      if (sql.includes('UPDATE public.quotations') && sql.includes('ACCEPTED')) {
        return { rows: [{ customer_decision_recorded_at: '2026-12-11T12:00:00Z' }] };
      }
      if (sql.includes('FROM public.project_stages')) {
        return { rows: [{ stage_id: 5 }] };
      }
      if (sql.includes('INSERT INTO public.finance_audit_history')) return { rows: [{ audit_id: 1 }] };
      return { rows: [] };
    };

    const okAccept = await sendRequest(server, {
      method: 'POST', path: '/quotations/10/accept',
      headers: { Cookie: accCookie, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        _csrf: csrf,
        customerDecisionSource: 'EMAIL',
        customerDecisionReceivedAt: '2026-12-10T14:30',
        customerDecisionNotes: 'Approved by email',
        customer_decision_recorded_by: '999',
        customer_decision_recorded_at: '2000-01-01T00:00:00Z',
      }).toString(),
    });
    assert.strictEqual(okAccept.statusCode, 200);
    const body = JSON.parse(okAccept.text);
    assert.strictEqual(body.customerDecisionRecordedBy, 3);
    assert.strictEqual(body.customerDecisionRecordedAt, '2026-12-11T12:00:00Z');
  });
});
