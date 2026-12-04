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
    secret: 'budgets_integration_test_secret_32_bytes',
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

describe('Budgets Routes Integration', () => {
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
    mockDbQueryHandler = async () => ({ rows: [] });
  });

  it('redirects unauthenticated requests to /login', async () => {
    const res = await sendRequest(server, {
      method: 'GET',
      path: '/budgets',
      headers: { Accept: 'text/html' },
    });
    assert.strictEqual(res.statusCode, 302);
    assert.ok(res.headers.location && res.headers.location.includes('/login'));
  });

  it('denies PROJECT_MANAGER with 403 on GET /budgets and GET /budgets/:budgetId', async () => {
    const pm = await loginAs(server, 'pm@test.local');
    const listRes = await sendRequest(server, {
      method: 'GET',
      path: '/budgets',
      headers: { Cookie: pm.cookie, Accept: 'application/json' },
    });
    assert.strictEqual(listRes.statusCode, 403);

    const detailRes = await sendRequest(server, {
      method: 'GET',
      path: '/budgets/10',
      headers: { Cookie: pm.cookie, Accept: 'application/json' },
    });
    assert.strictEqual(detailRes.statusCode, 403);
  });

  it('allows ACCOUNTS and OWNER to access GET /budgets (200)', async () => {
    const acc = await loginAs(server, 'accounts@test.local');
    const owner = await loginAs(server, 'owner@test.local');

    mockDbQueryHandler = async (sql) => {
      if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 1 }] };
      return {
        rows: [
          {
            budget_id: '10',
            project_id: '5',
            design_id: '3',
            version_number: '1',
            approval_status: 'PENDING',
            created_at: new Date(),
            approved_at: null,
            project_code: 'SBL-2026-0005',
            project_name: 'Mall Sign',
            project_status: 'ACTIVE',
            customer_name: 'Dialog',
            stage_order: '4',
            stage_name: 'BUDGET_AND_QUOTATION',
            prepared_by_name: 'Accounts',
            approved_by_name: null,
            item_count: '2',
            total_cost: '75000',
          },
        ],
      };
    };

    const accRes = await sendRequest(server, {
      method: 'GET',
      path: '/budgets',
      headers: { Cookie: acc.cookie, Accept: 'application/json' },
    });
    assert.strictEqual(accRes.statusCode, 200);
    assert.strictEqual(JSON.parse(accRes.text).budgets.length, 1);

    const ownerRes = await sendRequest(server, {
      method: 'GET',
      path: '/budgets',
      headers: { Cookie: owner.cookie, Accept: 'text/html' },
    });
    assert.strictEqual(ownerRes.statusCode, 200);
    assert.ok(ownerRes.text.includes('BDG-10'));
  });

  it('returns 400 for invalid budgetId and 404 for missing budget on GET /budgets/:budgetId', async () => {
    const acc = await loginAs(server, 'accounts@test.local');

    const badRes = await sendRequest(server, {
      method: 'GET',
      path: '/budgets/not-a-number',
      headers: { Cookie: acc.cookie, Accept: 'application/json' },
    });
    assert.strictEqual(badRes.statusCode, 400);

    const notFoundRes = await sendRequest(server, {
      method: 'GET',
      path: '/budgets/999',
      headers: { Cookie: acc.cookie, Accept: 'application/json' },
    });
    assert.strictEqual(notFoundRes.statusCode, 404);
  });

  it('enforces CSRF protection and role authorization on Phase 2 budget mutation routes', async () => {
    const pm = await loginAs(server, 'pm@test.local');
    const acc = await loginAs(server, 'accounts@test.local');

    // Missing CSRF token on POST /budgets -> 403
    const noCsrfRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets',
      headers: {
        Cookie: acc.cookie,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ projectId: 5 }),
    });
    assert.strictEqual(noCsrfRes.statusCode, 403);

    // Fetch a valid CSRF token from GET /budgets
    const pageRes = await sendRequest(server, {
      method: 'GET',
      path: '/budgets',
      headers: { Cookie: acc.cookie, Accept: 'text/html' },
    });
    const csrfMatch = /name="_csrf" value="([0-9a-f]{64})"/.exec(pageRes.text);
    assert.ok(csrfMatch);

    // ACCOUNTS cannot approve or request revision (OWNER-only routes) -> 403
    const accApproveRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/approve',
      headers: {
        Cookie: acc.cookie,
        'X-CSRF-Token': csrfMatch[1],
        Accept: 'application/json',
      },
    });
    assert.strictEqual(accApproveRes.statusCode, 403);

    const accRevRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/request-revision',
      headers: {
        Cookie: acc.cookie,
        'X-CSRF-Token': csrfMatch[1],
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ revisionReason: 'Test' }),
    });
    assert.strictEqual(accRevRes.statusCode, 403);

    // PROJECT_MANAGER denied on POST /budgets -> 403
    const pmPageRes = await sendRequest(server, {
      method: 'GET',
      path: '/dashboard/pm',
      headers: { Cookie: pm.cookie, Accept: 'text/html' },
    });
    const pmCsrf = /name="_csrf" value="([0-9a-f]{64})"/.exec(pmPageRes.text);
    const pmPostRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets',
      headers: {
        Cookie: pm.cookie,
        ...(pmCsrf ? { 'X-CSRF-Token': pmCsrf[1] } : {}),
        Accept: 'application/json',
      },
    });
    assert.strictEqual(pmPostRes.statusCode, 403);
  });

  it('allows ACCOUNTS preparation routes and OWNER review routes with valid CSRF and returns 400 on invalid inputs', async () => {
    const acc = await loginAs(server, 'accounts@test.local');
    const owner = await loginAs(server, 'owner@test.local');

    const accPage = await sendRequest(server, {
      method: 'GET',
      path: '/budgets',
      headers: { Cookie: acc.cookie, Accept: 'text/html' },
    });
    const accCsrf = /name="_csrf" value="([0-9a-f]{64})"/.exec(accPage.text)[1];

    const ownerPage = await sendRequest(server, {
      method: 'GET',
      path: '/budgets',
      headers: { Cookie: owner.cookie, Accept: 'text/html' },
    });
    const ownerCsrf = /name="_csrf" value="([0-9a-f]{64})"/.exec(ownerPage.text)[1];

    // Unauthenticated POST without CSRF -> rejected (403 CSRF / 302 login)
    const unauthPost = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/submit',
      headers: { Accept: 'text/html' },
    });
    assert.ok(unauthPost.statusCode === 403 || unauthPost.statusCode === 302);

    // ACCOUNTS creates DRAFT budget (Stage 4 + approved design) -> 201
    mockDbQueryHandler = async (sql) => {
      if (sql.includes('FROM public.projects')) {
        return {
          rows: [
            {
              project_id: '5',
              project_status: 'ACTIVE',
              current_stage_id: '4',
              stage_order: 4,
              stage_name: 'BUDGET_AND_QUOTATION',
              stage_is_active: true,
            },
          ],
        };
      }
      if (sql.includes('FROM public.design_versions')) return { rows: [{ design_id: '9' }] };
      if (sql.includes('MAX(version_number)')) return { rows: [{ next_version: 1 }] };
      if (sql.includes('INSERT INTO public.budgets')) {
        return {
          rows: [{ budget_id: '10', project_id: '5', design_id: '9', version_number: 1, approval_status: 'DRAFT' }],
        };
      }
      return { rows: [] };
    };

    const createRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets',
      headers: {
        Cookie: acc.cookie,
        'X-CSRF-Token': accCsrf,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ projectId: 5 }),
    });
    assert.strictEqual(createRes.statusCode, 201);
    assert.strictEqual(JSON.parse(createRes.text).budget.budgetId, 10);

    // Invalid item add -> 400
    const badItemRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/items',
      headers: {
        Cookie: acc.cookie,
        'X-CSRF-Token': accCsrf,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ itemName: '', category: 'Bad', quantity: '0', unitCost: '-1' }),
    });
    assert.strictEqual(badItemRes.statusCode, 400);

    // ACCOUNTS adds, updates, deletes item, and submits budget (prepared_by = 3 matches accounts@test.local)
    mockDbQueryHandler = async (sql) => {
      if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
        return { rows: [{ budget_id: '10', project_id: '5', approval_status: 'DRAFT', prepared_by: '3' }] };
      }
      if (sql.includes('FROM public.budget_items') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              budget_item_id: '101',
              item_name: 'Frame',
              category: 'Materials',
              quantity: '1.00',
              unit_cost: '1000.00',
              total_cost: '1000.00',
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO public.budget_items') || sql.includes('UPDATE public.budget_items')) {
        return {
          rows: [
            {
              budget_item_id: '101',
              budget_id: '10',
              item_name: 'Frame',
              category: 'Materials',
              description: null,
              quantity: '1.25',
              unit_cost: '0.10',
              total_cost: '0.13',
            },
          ],
        };
      }
      if (sql.includes('COUNT(*)::int AS item_count')) return { rows: [{ item_count: 1 }] };
      return { rows: [] };
    };

    const addRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/items',
      headers: {
        Cookie: acc.cookie,
        'X-CSRF-Token': accCsrf,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ itemName: 'Frame', category: 'Materials', quantity: '1.25', unitCost: '0.10' }),
    });
    assert.strictEqual(addRes.statusCode, 201);

    const editRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/items/101/edit',
      headers: {
        Cookie: acc.cookie,
        'X-CSRF-Token': accCsrf,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ itemName: 'Frame', category: 'Materials', quantity: '1.25', unitCost: '0.10' }),
    });
    assert.strictEqual(editRes.statusCode, 200);

    const delRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/items/101/delete',
      headers: {
        Cookie: acc.cookie,
        'X-CSRF-Token': accCsrf,
        Accept: 'application/json',
      },
    });
    assert.strictEqual(delRes.statusCode, 200);

    const submitRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/submit',
      headers: {
        Cookie: acc.cookie,
        'X-CSRF-Token': accCsrf,
        Accept: 'application/json',
      },
    });
    assert.strictEqual(submitRes.statusCode, 200);
    assert.strictEqual(JSON.parse(submitRes.text).budget.approvalStatus, 'PENDING');

    // OWNER approves and requests revision on PENDING budget
    mockDbQueryHandler = async (sql) => {
      if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
        return { rows: [{ budget_id: '10', project_id: '5', approval_status: 'PENDING' }] };
      }
      return { rows: [] };
    };

    const approveRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/approve',
      headers: {
        Cookie: owner.cookie,
        'X-CSRF-Token': ownerCsrf,
        Accept: 'application/json',
      },
    });
    assert.strictEqual(approveRes.statusCode, 200);
    assert.strictEqual(JSON.parse(approveRes.text).budget.approvalStatus, 'APPROVED');

    const badRevRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/request-revision',
      headers: {
        Cookie: owner.cookie,
        'X-CSRF-Token': ownerCsrf,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ revisionReason: '   ' }),
    });
    assert.strictEqual(badRevRes.statusCode, 400);

    const revRes = await sendRequest(server, {
      method: 'POST',
      path: '/budgets/10/request-revision',
      headers: {
        Cookie: owner.cookie,
        'X-CSRF-Token': ownerCsrf,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ revisionReason: 'Adjust labour cost' }),
    });
    assert.strictEqual(revRes.statusCode, 200);
    assert.strictEqual(JSON.parse(revRes.text).budget.approvalStatus, 'REJECTED');
  });

  it('GET /budgets?projectId=5 preselects project 5 in the Create New Draft Budget form for ACCOUNTS', async () => {
    const accounts = await loginAs(server, 'accounts@test.local');

    mockDbQueryHandler = async (sql) => {
      if (sql.includes('COUNT(*)::int AS total_count')) {
        return { rows: [{ total_count: 0 }] };
      }
      if (sql.includes('next_version_number')) {
        return {
          rows: [
            {
              project_id: '5',
              project_code: 'SBL-2026-0005',
              project_name: 'Keells Pylon Sign',
              customer_name: 'JayKay Marketing',
              design_id: '8',
              design_version_number: 1,
              next_version_number: 1,
            },
            {
              project_id: '6',
              project_code: 'SBL-2026-0006',
              project_name: 'Other Project',
              customer_name: 'Other Customer',
              design_id: '9',
              design_version_number: 1,
              next_version_number: 1,
            },
          ],
        };
      }
      return { rows: [] };
    };

    const res = await sendRequest(server, {
      method: 'GET',
      path: '/budgets?projectId=5',
      headers: {
        Cookie: accounts.cookie,
        Accept: 'text/html',
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.text.includes('Create New Draft Budget'));
    assert.ok(res.text.includes('<option value="5" selected>'));
    assert.ok(!res.text.includes('<option value="6" selected>'));
  });
});
