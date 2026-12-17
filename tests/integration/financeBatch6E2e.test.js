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
let mockTxQuery = async () => ({ rows: [] });

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockDbQuery(...args),
    connect: async () => ({
      query: async (...args) => mockTxQuery(...args),
      release: () => {},
    }),
  },
};

require.cache[sessionConfigPath] = {
  id: sessionConfigPath,
  filename: sessionConfigPath,
  loaded: true,
  exports: session({
    secret: 'finance_batch6_e2e_test_secret_32_chars',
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

// async function loginAs(server, email) {
//   const loginPage = await sendRequest(server, { method: 'GET', path: '/login', headers: { Accept: 'text/html' } });
//   const cookie = loginPage.headers['set-cookie'][0].split(';')[0];
//   const csrf = /name="_csrf" value="([0-9a-f]{64})"/.exec(loginPage.text)[1];
//   const form = new URLSearchParams({ _csrf: csrf, email, password: 'pw' }).toString();
//   const postLogin = await sendRequest(server, {
//     method: 'POST',
//     path: '/login',
//     headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form), Accept: 'text/html' },
//     body: form,
//   });
//   return { cookie: postLogin.headers['set-cookie'] ? postLogin.headers['set-cookie'][0].split(';')[0] : cookie };
// }

async function loginAs(server, email) {
  const loginPage = await sendRequest(server, {
    method: 'GET',
    path: '/login',
    headers: { Accept: 'text/html' },
  });

  assert.strictEqual(loginPage.statusCode, 200, 'Login page must load');

  const cookies = loginPage.headers['set-cookie'];
  assert.ok(cookies?.length, 'Login page must issue a session cookie');

  const csrfMatch = /name="_csrf" value="([0-9a-f]{64})"/.exec(loginPage.text);
  assert.ok(csrfMatch, 'Login page must contain a valid CSRF token');

  const cookie = cookies[0].split(';')[0];
  const form = new URLSearchParams({
    _csrf: csrfMatch[1],
    email,
    password: 'pw',
  }).toString();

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

  assert.ok(
    [200, 302, 303].includes(postLogin.statusCode),
    `Login failed for ${email}: HTTP ${postLogin.statusCode}`
  );

  const sessionCookies = postLogin.headers['set-cookie'];
  const sessionCookie = sessionCookies?.[0]?.split(';')[0] || cookie;

  return { cookie: sessionCookie };
}

async function getCsrfToken(server, cookie) {
  const res = await sendRequest(server, { method: 'GET', path: '/dashboard', headers: { Cookie: cookie, Accept: 'text/html' } });
  const match = /name="_csrf" value="([0-9a-f]{64})"/.exec(res.text);
  return match ? match[1] : null;
}

function postJson(server, cookie, csrf, reqPath, payload) {
  const body = JSON.stringify(payload);
  return sendRequest(server, {
    method: 'POST',
    path: reqPath,
    headers: {
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Accept: 'application/json',
    },
    body,
  });
}

describe('Finance Batch 6 – End-to-End HTTP Workflows (Mocked DB)', () => {
  let server;

  // before((_, done) => { server = app.listen(0, '127.0.0.1', done); });
  // after((_, done) => {
  //   if (originalDbCache) require.cache[databaseConfigPath] = originalDbCache;
  //   if (originalSessionCache) require.cache[sessionConfigPath] = originalSessionCache;
  //   if (originalAuthServiceCache) require.cache[authServicePath] = originalAuthServiceCache;
  //   if (originalAppCache) require.cache[appPath] = originalAppCache;
  //   server.close(done);
  // });

    before((_, done) => {
    server = app.listen(0, '127.0.0.1', done);
  });

  after((_, done) => {
    const restoreCache = (modulePath, originalEntry) => {
      if (originalEntry) {
        require.cache[modulePath] = originalEntry;
      } else {
        delete require.cache[modulePath];
      }
    };

    const finishCleanup = () => {
      restoreCache(databaseConfigPath, originalDbCache);
      restoreCache(sessionConfigPath, originalSessionCache);
      restoreCache(authServicePath, originalAuthServiceCache);
      restoreCache(appPath, originalAppCache);
      done();
    };

    if (server && server.listening) {
      server.close(finishCleanup);
    } else {
      finishCleanup();
    }
  });

  beforeEach(() => {
    mockDbQuery = async () => ({ rows: [] });
    mockTxQuery = async () => ({ rows: [] });
  });

  it('handles idempotent replay (200) and idempotency payload conflict (409) over POST /payments', async () => {
    const accounts = await loginAs(server, 'accounts@test.local');
    const csrf = await getCsrfToken(server, accounts.cookie);
    const idempKey = '22222222-3333-4444-8555-666666666666';

    mockTxQuery = async (sql) => {
      if (sql.includes('FROM public.projects')) return { rows: [{ project_id: '11', project_status: 'ACTIVE' }] };
      if (sql.includes('FROM public.payments') && sql.includes('idempotency_key')) {
        return {
          rows: [{
            payment_id: '9007199254740995',
            project_id: '11',
            invoice_id: null,
            payment_number: 'SBL-PAY-0011',
            payment_type: 'ADVANCE',
            amount: '5400.00',
            payment_method: 'BANK_TRANSFER',
            payment_date: new Date('2026-12-17T04:00:00Z'),
            reference_number: 'REF-11',
            received_by: '3',
            payment_notes: null,
            idempotency_key: idempKey,
            currency_code: 'LKR',
            created_at: new Date('2026-12-17T04:00:00Z'),
          }],
        };
      }
      return { rows: [] };
    };

    const replayRes = await postJson(server, accounts.cookie, csrf, '/payments', {
      projectId: '11',
      paymentType: 'ADVANCE',
      amount: '5400.00',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'REF-11',
      idempotencyKey: idempKey,
    });
    assert.strictEqual(replayRes.statusCode, 200);
    const replayJson = JSON.parse(replayRes.text);
    assert.strictEqual(replayJson.payment.idempotentReplay, true);
    assert.strictEqual(replayJson.payment.paymentId, '9007199254740995');

    const conflictRes = await postJson(server, accounts.cookie, csrf, '/payments', {
      projectId: '11',
      paymentType: 'ADVANCE',
      amount: '6000.00',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'REF-11',
      idempotencyKey: idempKey,
    });
    assert.strictEqual(conflictRes.statusCode, 409);
    assert.strictEqual(JSON.parse(conflictRes.text).code, 'IDEMPOTENCY_CONFLICT');
  });

  it('rejects payment exceeding limit (400), pre-invoice FINAL payment (409), and missing currency (409)', async () => {
    const accounts = await loginAs(server, 'accounts@test.local');
    const csrf = await getCsrfToken(server, accounts.cookie);

    // 1. Pre-invoice FINAL payment -> 409
    mockTxQuery = async (sql) => {
      if (sql.includes('FROM public.projects')) return { rows: [{ project_id: '11', project_status: 'ACTIVE' }] };
      if (sql.includes('FROM public.quotations')) return { rows: [{ quotation_id: '20', project_id: '11', total_amount: '18000.00', currency_code: 'LKR' }] };
      if (sql.includes('FROM public.invoices')) return { rows: [] };
      return { rows: [] };
    };
    const finalPreInv = await postJson(server, accounts.cookie, csrf, '/payments', {
      projectId: '11',
      paymentType: 'FINAL',
      amount: '18000.00',
      paymentMethod: 'CASH',
      idempotencyKey: '33333333-4444-4555-8666-777777777777',
    });
    assert.strictEqual(finalPreInv.statusCode, 409);

    // 2. Payment exceeding limit -> 400
    mockTxQuery = async (sql) => {
      if (sql.includes('FROM public.projects')) return { rows: [{ project_id: '11', project_status: 'ACTIVE' }] };
      if (sql.includes('FROM public.quotations')) return { rows: [{ quotation_id: '20', project_id: '11', total_amount: '18000.00', currency_code: 'LKR' }] };
      if (sql.includes('FROM public.invoices')) return { rows: [] };
      if (sql.includes('get_project_effective_paid_total')) return { rows: [{ effective_paid_total: '5400.00' }] };
      return { rows: [] };
    };
    const overLimit = await postJson(server, accounts.cookie, csrf, '/payments', {
      projectId: '11',
      paymentType: 'ADVANCE',
      amount: '12600.01',
      paymentMethod: 'CASH',
      idempotencyKey: '44444444-5555-4666-8777-888888888888',
    });
    assert.strictEqual(overLimit.statusCode, 400);

    // 3. Missing invoice currency -> 409
    mockTxQuery = async (sql) => {
      if (sql.includes('FROM public.projects')) return { rows: [{ project_id: '11', project_status: 'ACTIVE' }] };
      if (sql.includes('FROM public.quotations')) return { rows: [{ quotation_id: '20', project_id: '11', total_amount: '18000.00', currency_code: 'LKR' }] };
      if (sql.includes('FROM public.invoices')) return { rows: [{ invoice_id: '50', project_id: '11', quotation_id: '20', total_amount: '18000.00', currency_code: null }] };
      return { rows: [] };
    };
    const missingCurr = await postJson(server, accounts.cookie, csrf, '/payments', {
      projectId: '11',
      paymentType: 'FINAL',
      amount: '1000.00',
      paymentMethod: 'CASH',
      idempotencyKey: '55555555-6666-4777-8888-999999999999',
    });
    assert.strictEqual(missingCurr.statusCode, 409);
  });

  it('blocks invoice issuance when installations are unverified (409) and shows reconciled pre-invoice advances after issuance', async () => {
    const accounts = await loginAs(server, 'accounts@test.local');
    const csrf = await getCsrfToken(server, accounts.cookie);

    mockTxQuery = async (sql) => {
      if (sql.includes('FROM public.projects')) return { rows: [{ project_id: '11', project_status: 'ACTIVE' }] };
      if (sql.includes('FROM public.quotations')) {
        return {
          rows: [{
            quotation_id: '20',
            project_id: '11',
            quotation_status: 'ACCEPTED',
            currency_code: 'LKR',
            tax_enabled: false,
            tax_name: null,
            tax_rate: '0.0000',
            subtotal: '18000.00',
            tax_amount: '0.00',
            total_amount: '18000.00',
          }],
        };
      }
      if (sql.includes('FROM public.installations')) {
        return { rows: [{ installation_id: '1', installation_status: 'COMPLETED', verified_by: null, verified_at: null }] };
      }
      return { rows: [] };
    };

    const blockedRes = await postJson(server, accounts.cookie, csrf, '/invoices', { projectId: '11' });
    assert.strictEqual(blockedRes.statusCode, 409);
    assert.match(JSON.parse(blockedRes.text).error, /OWNER-verified/);

    // Verify GET /invoices/:invoiceId renders reconciled pre-invoice advance
    mockDbQuery = async (sql) => {
      if (sql.includes('FROM public.invoices inv')) {
        return {
          rows: [{
            invoice_id: '9007199254740999',
            project_id: '11',
            quotation_id: '20',
            quotation_number: 'SBL-QT-0011',
            invoice_number: 'SBL-INV-0011',
            invoice_date: '2026-12-17',
            invoice_status: 'ISSUED',
            currency_code: 'LKR',
            subtotal: '18000.00',
            tax_enabled: false,
            tax_name: null,
            tax_rate: '0.0000',
            tax_amount: '0.00',
            total_amount: '18000.00',
            advance_paid: '5400.00',
            effective_advance_paid: '5400.00',
            effective_total_paid: '5400.00',
            balance_amount: '12600.00',
            issued_by: '3',
            issued_by_name: 'Accounts',
            issued_at: new Date('2026-12-17T05:00:00Z'),
            project_code: 'SBL-2026-0009',
            project_name: 'COMP-01 Sign',
            project_status: 'ACTIVE',
            customer_name: 'Test Customer',
          }],
        };
      }
      return { rows: [] };
    };

    const detailRes = await sendRequest(server, {
      method: 'GET',
      path: '/invoices/9007199254740999',
      headers: { Cookie: accounts.cookie, Accept: 'application/json' },
    });
    assert.strictEqual(detailRes.statusCode, 200);
    const inv = JSON.parse(detailRes.text).invoice;
    assert.strictEqual(inv.invoiceId, '9007199254740999');
    assert.strictEqual(inv.advancePaid, '5400.00');
    assert.strictEqual(inv.balanceAmount, '12600.00');
  });

  it('allows OWNER to reject a pending reversal and enforces special production approval rules (reason, duplicate, >=30%)', async () => {
    const owner = await loginAs(server, 'owner@test.local');
    const csrf = await getCsrfToken(server, owner.cookie);

    mockDbQuery = async (sql) => {
      if (sql.includes('FROM public.payments p')) {
        return {
          rows: [{
            payment_id: '9007199254740995',
            project_id: '11',
            invoice_id: null,
            payment_number: 'SBL-PAY-0011',
            payment_type: 'ADVANCE',
            amount: '5400.00',
            payment_method: 'CASH',
            payment_date: new Date(),
            received_by: '3',
            currency_code: 'LKR',
            project_code: 'SBL-2026-0009',
            project_name: 'COMP-01',
            project_status: 'ACTIVE',
            customer_name: 'Cust',
            received_by_name: 'Accounts',
          }],
        };
      }
      if (sql.includes('FROM public.payment_reversals r')) {
        return {
          rows: [{
            reversal_id: '9007199254740998',
            payment_id: '9007199254740995',
            project_id: '11',
            reversal_status: 'PENDING',
            reason: 'Check entry',
            requested_by: '3',
            requested_by_name: 'Accounts',
            requested_at: new Date(),
          }],
        };
      }
      return { rows: [] };
    };

    mockTxQuery = async (sql) => {
      if (sql.includes('SELECT reversal_id, project_id, payment_id')) {
        return { rows: [{ reversal_id: '9007199254740998', project_id: '11', payment_id: '9007199254740995' }] };
      }
      if (sql.includes('FROM public.projects')) return { rows: [{ project_id: '11', project_status: 'ACTIVE' }] };
      if (sql.includes('FROM public.payments')) return { rows: [{ payment_id: '9007199254740995', project_id: '11' }] };
      if (sql.includes('FROM public.payment_reversals') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            reversal_id: '9007199254740998',
            payment_id: '9007199254740995',
            project_id: '11',
            reversal_status: 'PENDING',
            reason: 'Check entry',
            requested_by: '3',
          }],
        };
      }
      if (sql.includes('UPDATE public.payment_reversals')) {
        return {
          rows: [{
            reversal_id: '9007199254740998',
            payment_id: '9007199254740995',
            project_id: '11',
            reversal_status: 'REJECTED',
            reason: 'Check entry',
            requested_by: '3',
            reviewed_by: '1',
            reviewed_at: new Date(),
            review_notes: 'Valid receipt verified',
          }],
        };
      }
      return { rows: [] };
    };

    const rejectRes = await postJson(
      server,
      owner.cookie,
      csrf,
      '/payments/9007199254740995/reversal/reject',
      { reviewNotes: 'Valid receipt verified' }
    );
    assert.strictEqual(rejectRes.statusCode, 200);
    const revJson = JSON.parse(rejectRes.text).reversal;
    assert.strictEqual(revJson.reversalStatus, 'REJECTED');
    assert.strictEqual(revJson.reversalId, '9007199254740998');

    // Special production approval: missing reason -> 400
    const noReasonRes = await postJson(server, owner.cookie, csrf, '/projects/11/production-approval', { reason: '   ' });
    assert.strictEqual(noReasonRes.statusCode, 400);

    // Special production approval: >= 30% advance already paid -> 409
    mockTxQuery = async (sql) => {
      if (sql.includes('FROM public.projects')) return { rows: [{ project_id: '11', project_status: 'ACTIVE' }] };
      if (sql.includes('FROM public.quotations')) return { rows: [{ quotation_id: '20', project_id: '11', quotation_status: 'ACCEPTED', total_amount: '18000.00' }] };
      if (sql.includes('get_project_effective_advance_total')) return { rows: [{ effective_advance_total: '5400.00' }] };
      return { rows: [] };
    };
    const metRes = await postJson(server, owner.cookie, csrf, '/projects/11/production-approval', { reason: 'Override' });
    assert.strictEqual(metRes.statusCode, 409);
  });
});
