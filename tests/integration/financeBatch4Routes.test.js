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
    secret: 'finance_batch4_routes_test_secret_32_chars',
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

async function getCsrfToken(server, cookie) {
  const res = await sendRequest(server, { method: 'GET', path: '/dashboard', headers: { Cookie: cookie, Accept: 'text/html' } });
  const match = /name="_csrf" value="([0-9a-f]{64})"/.exec(res.text);
  return match ? match[1] : null;
}

describe('Finance Batch 4+5 Routes Integration', () => {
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
    mockDbQuery = async () => ({ rows: [] });
    mockTxQuery = async () => ({ rows: [] });
  });

  it('denies PROJECT_MANAGER access to all payment, reversal, invoice, and production approval routes', async () => {
    const { cookie } = await loginAs(server, 'pm@test.local');
    const csrf = await getCsrfToken(server, cookie);

    const getRoutes = ['/payments', '/payments/1', '/invoices', '/invoices/1', '/production-approvals'];
    for (const r of getRoutes) {
      const res = await sendRequest(server, { method: 'GET', path: r, headers: { Cookie: cookie, Accept: 'application/json' } });
      assert.strictEqual(res.statusCode, 403, `PM GET ${r} must be 403`);
    }

    const postRoutes = [
      '/payments',
      '/payments/1/reversal',
      '/payments/1/reversal/approve',
      '/payments/1/reversal/reject',
      '/invoices',
      '/projects/1/production-approval',
    ];
    for (const r of postRoutes) {
      const body = new URLSearchParams({ _csrf: csrf }).toString();
      const res = await sendRequest(server, {
        method: 'POST',
        path: r,
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
          Accept: 'application/json',
        },
        body,
      });
      assert.strictEqual(res.statusCode, 403, `PM POST ${r} must be 403`);
    }
  });

  it('denies ACCOUNTS access to OWNER-only reversal review and production special approval routes', async () => {
    const { cookie } = await loginAs(server, 'accounts@test.local');
    const csrf = await getCsrfToken(server, cookie);

    const getRes = await sendRequest(server, {
      method: 'GET',
      path: '/production-approvals',
      headers: { Cookie: cookie, Accept: 'application/json' },
    });
    assert.strictEqual(getRes.statusCode, 403);

    const ownerOnlyPosts = [
      '/payments/1/reversal/approve',
      '/payments/1/reversal/reject',
      '/projects/1/production-approval',
    ];
    for (const r of ownerOnlyPosts) {
      const body = new URLSearchParams({ _csrf: csrf }).toString();
      const res = await sendRequest(server, {
        method: 'POST',
        path: r,
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
          Accept: 'application/json',
        },
        body,
      });
      assert.strictEqual(res.statusCode, 403, `ACCOUNTS POST ${r} must be 403`);
    }
  });

  it('enforces CSRF protection on all unsafe finance POST routes', async () => {
    const { cookie } = await loginAs(server, 'owner@test.local');
    const postRoutes = [
      '/payments',
      '/payments/1/reversal',
      '/payments/1/reversal/approve',
      '/payments/1/reversal/reject',
      '/invoices',
      '/projects/1/production-approval',
    ];
    for (const r of postRoutes) {
      const body = JSON.stringify({ projectId: 1 });
      const res = await sendRequest(server, {
        method: 'POST',
        path: r,
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Accept: 'application/json',
        },
        body,
      });
      assert.strictEqual(res.statusCode, 403, `Missing CSRF on POST ${r} must be 403`);
    }
  });

  it('allows ACCOUNTS to record a pre-invoice ADVANCE payment with idempotency key and trusted session actor', async () => {
    const { cookie } = await loginAs(server, 'accounts@test.local');
    const csrf = await getCsrfToken(server, cookie);
    const idempKey = '11111111-2222-4333-8444-555555555555';
    let capturedActorId = null;
    let capturedReceivedBy = null;

    mockTxQuery = async (sql, params) => {
      if (sql.includes("set_config('app.current_user_id'")) {
        capturedActorId = params[0];
        return { rows: [] };
      }
      if (sql.includes('FROM public.projects')) {
        return { rows: [{ project_id: 10, project_status: 'ACTIVE' }] };
      }
      if (sql.includes('FROM public.payments') && sql.includes('idempotency_key')) {
        return { rows: [] };
      }
      if (sql.includes('FROM public.quotations')) {
        return { rows: [{ quotation_id: 20, project_id: 10, total_amount: '100000.00', currency_code: 'USD' }] };
      }
      if (sql.includes('FROM public.invoices')) {
        return { rows: [] }; // Pre-invoice!
      }
      if (sql.includes('get_project_effective_paid_total')) {
        return { rows: [{ effective_paid_total: '0.00' }] };
      }
      if (sql.includes('next_finance_document_number')) {
        return { rows: [{ document_number: 'SBL-PAY-0001' }] };
      }
      if (sql.includes('INSERT INTO public.payments')) {
        capturedReceivedBy = params[8];
        return {
          rows: [{
            payment_id: 55,
            project_id: 10,
            invoice_id: null,
            payment_number: 'SBL-PAY-0001',
            payment_type: 'ADVANCE',
            amount: '30000.00',
            payment_method: 'BANK_TRANSFER',
            payment_date: new Date('2026-12-17T03:00:00Z'),
            reference_number: 'TRX-123',
            received_by: 3,
            payment_notes: null,
            idempotency_key: idempKey,
            currency_code: 'USD',
            created_at: new Date('2026-12-17T03:00:00Z'),
          }],
        };
      }
      return { rows: [] };
    };

    const payload = JSON.stringify({
      projectId: 10,
      paymentType: 'ADVANCE',
      amount: '30000.00',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'TRX-123',
      idempotencyKey: idempKey,
      received_by: 999, // spoofed, must be ignored
    });

    const res = await sendRequest(server, {
      method: 'POST',
      path: '/payments',
      headers: {
        Cookie: cookie,
        'X-CSRF-Token': csrf,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        Accept: 'application/json',
      },
      body: payload,
    });

    assert.strictEqual(res.statusCode, 201);
    const json = JSON.parse(res.text);
    assert.strictEqual(json.payment.paymentNumber, 'SBL-PAY-0001');
    assert.strictEqual(json.payment.invoiceId, null);
    assert.strictEqual(json.payment.currencyCode, 'USD');
    assert.strictEqual(capturedActorId, '3');
    assert.strictEqual(capturedReceivedBy, '3');
  });

  it('allows ACCOUNTS to request reversal and OWNER to approve it', async () => {
    const accounts = await loginAs(server, 'accounts@test.local');
    const accountsCsrf = await getCsrfToken(server, accounts.cookie);

    mockDbQuery = async (sql) => {
      if (sql.includes('FROM public.payments p')) {
        return {
          rows: [{
            payment_id: 55,
            project_id: 10,
            invoice_id: null,
            payment_number: 'SBL-PAY-0001',
            payment_type: 'ADVANCE',
            amount: '30000.00',
            payment_method: 'CASH',
            payment_date: new Date(),
            received_by: 3,
            currency_code: 'LKR',
            project_code: 'PRJ-10',
            project_name: 'Sign',
            project_status: 'ACTIVE',
            customer_name: 'Cust',
            received_by_name: 'Accounts',
          }],
        };
      }
      if (sql.includes('FROM public.payment_reversals r')) {
        return {
          rows: [{
            reversal_id: 77,
            payment_id: 55,
            project_id: 10,
            reversal_status: 'PENDING',
            reason: 'Wrong amount',
            requested_by: 3,
            requested_by_name: 'Accounts',
            requested_at: new Date(),
          }],
        };
      }
      return { rows: [] };
    };

    mockTxQuery = async (sql) => {
      if (sql.includes('FROM public.projects')) return { rows: [{ project_id: 10, project_status: 'ACTIVE' }] };
      if (sql.includes('FROM public.payments')) return { rows: [{ payment_id: 55, project_id: 10 }] };
      if (sql.includes('FROM public.payment_reversals') && sql.includes("IN ('PENDING', 'APPROVED')")) return { rows: [] };
      if (sql.includes('INSERT INTO public.payment_reversals')) {
        return {
          rows: [{
            reversal_id: 77,
            payment_id: 55,
            project_id: 10,
            reversal_status: 'PENDING',
            reason: 'Wrong amount',
            requested_by: 3,
            requested_at: new Date(),
          }],
        };
      }
      if (sql.includes('SELECT reversal_id, project_id, payment_id')) return { rows: [{ reversal_id: 77, project_id: 10, payment_id: 55 }] };
      if (sql.includes('FOR UPDATE') && sql.includes('FROM public.payment_reversals')) {
        return { rows: [{ reversal_id: 77, payment_id: 55, project_id: 10, reversal_status: 'PENDING', reason: 'Wrong amount', requested_by: 3 }] };
      }
      if (sql.includes('UPDATE public.payment_reversals')) {
        return {
          rows: [{
            reversal_id: 77,
            payment_id: 55,
            project_id: 10,
            reversal_status: 'APPROVED',
            reason: 'Wrong amount',
            requested_by: 3,
            reviewed_by: 1,
            reviewed_at: new Date(),
            review_notes: 'Confirmed',
          }],
        };
      }
      return { rows: [] };
    };

    const reqBody = JSON.stringify({ reason: 'Wrong amount' });
    const reqRes = await sendRequest(server, {
      method: 'POST',
      path: '/payments/55/reversal',
      headers: {
        Cookie: accounts.cookie,
        'X-CSRF-Token': accountsCsrf,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(reqBody),
        Accept: 'application/json',
      },
      body: reqBody,
    });
    assert.strictEqual(reqRes.statusCode, 201);

    const owner = await loginAs(server, 'owner@test.local');
    const ownerCsrf = await getCsrfToken(server, owner.cookie);
    const appBody = JSON.stringify({ reviewNotes: 'Confirmed' });
    const appRes = await sendRequest(server, {
      method: 'POST',
      path: '/payments/55/reversal/approve',
      headers: {
        Cookie: owner.cookie,
        'X-CSRF-Token': ownerCsrf,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(appBody),
        Accept: 'application/json',
      },
      body: appBody,
    });
    assert.strictEqual(appRes.statusCode, 200);
    assert.strictEqual(JSON.parse(appRes.text).reversal.reversalStatus, 'APPROVED');
  });

  it('allows ACCOUNTS/OWNER to issue final invoice when eligible and OWNER to grant special production approval', async () => {
    const owner = await loginAs(server, 'owner@test.local');
    const ownerCsrf = await getCsrfToken(server, owner.cookie);

    mockTxQuery = async (sql) => {
      if (sql.includes('FROM public.projects')) return { rows: [{ project_id: 10, project_status: 'ACTIVE' }] };
      if (sql.includes('FROM public.quotations')) {
        return {
          rows: [{
            quotation_id: 20,
            project_id: 10,
            quotation_status: 'ACCEPTED',
            currency_code: 'LKR',
            tax_enabled: true,
            tax_name: 'VAT',
            tax_rate: '18.0000',
            subtotal: '100000.00',
            tax_amount: '18000.00',
            total_amount: '118000.00',
          }],
        };
      }
      if (sql.includes('FROM public.installations')) {
        return { rows: [{ installation_id: 1, installation_status: 'COMPLETED', verified_by: 1, verified_at: new Date() }] };
      }
      if (sql.includes('FROM public.invoices')) return { rows: [] };
      if (sql.includes('get_project_effective_paid_total')) return { rows: [{ effective_paid_total: '35400.00' }] };
      if (sql.includes('next_finance_document_number')) return { rows: [{ document_number: 'SBL-INV-0001' }] };
      if (sql.includes('capture_document_branding_snapshot')) return { rows: [{ snapshot_id: 1 }] };
      if (sql.includes('INSERT INTO public.invoices')) {
        return {
          rows: [{
            invoice_id: 90,
            project_id: 10,
            quotation_id: 20,
            invoice_number: 'SBL-INV-0001',
            invoice_date: '2026-12-17',
            subtotal: '100000.00',
            tax_rate: '18.0000',
            tax_amount: '18000.00',
            total_amount: '118000.00',
            advance_paid: '35400.00',
            balance_amount: '82600.00',
            issued_by: 1,
            currency_code: 'LKR',
            tax_enabled: true,
            tax_name: 'VAT',
            issued_at: new Date(),
            invoice_status: 'ISSUED',
          }],
        };
      }
      if (sql.includes('get_project_effective_advance_total')) return { rows: [{ effective_advance_total: '10000.00' }] };
      if (sql.includes('FROM public.project_production_approvals')) return { rows: [] };
      if (sql.includes('INSERT INTO public.project_production_approvals')) {
        return {
          rows: [{
            approval_id: 5,
            project_id: 10,
            quotation_id: 20,
            required_advance_amount: '35400.00',
            effective_advance_at_approval: '10000.00',
            reason: 'VIP client approved',
            approved_by: 1,
            approved_at: new Date(),
          }],
        };
      }
      return { rows: [] };
    };

    const invBody = JSON.stringify({ projectId: 10 });
    const invRes = await sendRequest(server, {
      method: 'POST',
      path: '/invoices',
      headers: {
        Cookie: owner.cookie,
        'X-CSRF-Token': ownerCsrf,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(invBody),
        Accept: 'application/json',
      },
      body: invBody,
    });
    assert.strictEqual(invRes.statusCode, 201);
    assert.strictEqual(JSON.parse(invRes.text).invoice.invoiceNumber, 'SBL-INV-0001');

    const appBody = JSON.stringify({ reason: 'VIP client approved' });
    const appRes = await sendRequest(server, {
      method: 'POST',
      path: '/projects/10/production-approval',
      headers: {
        Cookie: owner.cookie,
        'X-CSRF-Token': ownerCsrf,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(appBody),
        Accept: 'application/json',
      },
      body: appBody,
    });
    assert.strictEqual(appRes.statusCode, 201);
    assert.strictEqual(JSON.parse(appRes.text).approval.approvalId, 5);
  });
});
