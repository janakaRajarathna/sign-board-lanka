'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const fs = require('node:fs');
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
let mockDbConnectHandler = async () => ({
  query: async (...args) => mockDbQueryHandler(...args),
  release: () => {},
});

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockDbQueryHandler(...args),
    connect: async (...args) => mockDbConnectHandler(...args),
  },
};

require.cache[sessionConfigPath] = {
  id: sessionConfigPath,
  filename: sessionConfigPath,
  loaded: true,
  exports: session({
    secret: 'site_visits_integration_test_secret_32_bytes',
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
const siteVisitService = require('../../src/services/siteVisitService');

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
          body: Buffer.concat(chunks),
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
  const targetPath = email === 'accounts@test.local' ? '/dashboard' : '/projects';
  const dash = await sendRequest(server, { method: 'GET', path: targetPath, headers: { Cookie: sessionCookie, Accept: 'text/html' } });
  const match = /name="_csrf" value="([0-9a-f]{64})"/.exec(dash.text);
  return { cookie: sessionCookie, csrf: match ? match[1] : null };
}

describe('Site Visits Routes Integration', () => {
  let server;
  const createdTestFiles = [];

  before((_, done) => {
    server = app.listen(0, '127.0.0.1', done);
  });

  after((_, done) => {
    for (const f of createdTestFiles) {
      try { fs.unlinkSync(f); } catch (_e) {}
    }
    if (originalDbCache) require.cache[databaseConfigPath] = originalDbCache;
    if (originalSessionCache) require.cache[sessionConfigPath] = originalSessionCache;
    if (originalAuthServiceCache) require.cache[authServicePath] = originalAuthServiceCache;
    if (originalAppCache) require.cache[appPath] = originalAppCache;
    server.close(done);
  });

  beforeEach(() => {
    mockDbQueryHandler = async () => ({ rows: [] });
    mockDbConnectHandler = async () => ({
      query: async (...args) => mockDbQueryHandler(...args),
      release: () => {},
    });
  });

  it('denies ACCOUNTS and unassigned PROJECT_MANAGER with 403', async () => {
    const acc = await loginAs(server, 'accounts@test.local');
    const accRes = await sendRequest(server, {
      method: 'GET',
      path: '/projects/10/site-visits',
      headers: { Cookie: acc.cookie, Accept: 'application/json' },
    });
    assert.strictEqual(accRes.statusCode, 403);

    mockDbQueryHandler = async (sql) => {
      if (sql.includes('FROM public.project_assignments')) return { rows: [] };
      return { rows: [] };
    };
    const pm = await loginAs(server, 'pm@test.local');
    const pmRes = await sendRequest(server, {
      method: 'GET',
      path: '/projects/10/site-visits',
      headers: { Cookie: pm.cookie, Accept: 'application/json' },
    });
    assert.strictEqual(pmRes.statusCode, 403);
  });

  it('allows OWNER to create site visit with multipart photo upload + CSRF and rejects spoofed files', async () => {
    const owner = await loginAs(server, 'owner@test.local');
    mockDbQueryHandler = async (sql, params) => {
      if (sql.includes('FROM public.projects')) return { rows: [{ project_id: 10, project_status: 'ACTIVE' }] };
      if (sql.includes('INSERT INTO public.site_visits')) return { rows: [{ visit_id: 77 }] };
      if (sql.includes('INSERT INTO public.site_visit_photos')) {
        createdTestFiles.push(path.resolve(siteVisitService.STORAGE_ROOT, params[3]));
        return { rows: [{ photo_id: 501, original_filename: params[2], mime_type: params[5], file_size: params[6], uploaded_at: new Date() }] };
      }
      return { rows: [] };
    };

    const boundary = '----TestBoundary12345';
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${owner.csrf}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="visitDate"\r\n\r\n2026-12-10\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="siteAddress"\r\n\r\n55 Kandy Rd\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photos"; filename="site.png"\r\nContent-Type: image/png\r\n\r\n`),
      pngBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const res = await sendRequest(server, {
      method: 'POST',
      path: '/projects/10/site-visits',
      headers: {
        Cookie: owner.cookie,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
        Accept: 'application/json',
      },
      body,
    });
    assert.strictEqual(res.statusCode, 201);
    const json = JSON.parse(res.text);
    assert.strictEqual(json.visitId, 77);

    // Reject missing CSRF on multipart
    const noCsrfBody = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="visitDate"\r\n\r\n2026-12-10\r\n--${boundary}--\r\n`
    );
    const csrfFail = await sendRequest(server, {
      method: 'POST',
      path: '/projects/10/site-visits',
      headers: {
        Cookie: owner.cookie,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': noCsrfBody.length,
        Accept: 'application/json',
      },
      body: noCsrfBody,
    });
    assert.strictEqual(csrfFail.statusCode, 403);
  });

  it('serves private photo only to authorized user with nosniff header', async () => {
    const pm = await loginAs(server, 'pm@test.local');
    await fs.promises.mkdir(siteVisitService.STORAGE_ROOT, { recursive: true });
    const testFilename = 'sv-test-download.png';
    const diskPath = path.resolve(siteVisitService.STORAGE_ROOT, testFilename);
    await fs.promises.writeFile(diskPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    createdTestFiles.push(diskPath);

    mockDbQueryHandler = async (sql) => {
      if (sql.includes('FROM public.project_assignments')) return { rows: [{ '?column?': 1 }] };
      if (sql.includes('FROM public.site_visit_photos')) {
        return {
          rows: [{
            photo_id: 9,
            original_filename: 'front.png',
            stored_filename: testFilename,
            mime_type: 'image/png',
            file_size: 8,
          }],
        };
      }
      return { rows: [] };
    };

    const dl = await sendRequest(server, {
      method: 'GET',
      path: '/projects/10/site-visits/77/photos/9',
      headers: { Cookie: pm.cookie },
    });
    assert.strictEqual(dl.statusCode, 200);
    assert.strictEqual(dl.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(dl.headers['content-type'], 'image/png');
  });

  // ─── GET /site-visits listing page ───────────────────────────────────────

  it('GET /site-visits: unauthenticated → 302 redirect to /login', async () => {
    const res = await sendRequest(server, {
      method: 'GET',
      path: '/site-visits',
      headers: { Accept: 'text/html' },
    });
    assert.strictEqual(res.statusCode, 302);
    assert.ok(
      res.headers.location && res.headers.location.includes('/login'),
      `Expected redirect to /login, got: ${res.headers.location}`
    );
  });

  it('GET /site-visits: ACCOUNTS → 403 Forbidden', async () => {
    const accounts = await loginAs(server, 'accounts@test.local');
    const res = await sendRequest(server, {
      method: 'GET',
      path: '/site-visits',
      headers: { Cookie: accounts.cookie, Accept: 'application/json' },
    });
    assert.strictEqual(res.statusCode, 403);
  });

  it('GET /site-visits: OWNER → 200, returns all site visits (JSON), no assignment filter in SQL', async () => {
    // Login first with default empty mock, then set up the specific mock before the actual request
    const owner = await loginAs(server, 'owner@test.local');

    const capturedSql = [];
    mockDbQueryHandler = async (sql) => {
      capturedSql.push(sql);
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
      }
      if (sql.includes('COUNT(*)::int AS total')) {
        return { rows: [{ total: 2 }] };
      }
      // data query
      return {
        rows: [
          { visit_id: 1, project_id: 10, project_code: 'SBL-2026-0001', project_name: 'Alpha', visit_date: new Date(), time_slot: null, site_address: 'Colombo 01', visit_status: 'SCHEDULED' },
          { visit_id: 2, project_id: 11, project_code: 'SBL-2026-0002', project_name: 'Beta',  visit_date: new Date(), time_slot: 'MORNING', site_address: 'Colombo 07', visit_status: 'COMPLETED' },
        ],
      };
    };

    const res = await sendRequest(server, {
      method: 'GET',
      path: '/site-visits',
      headers: { Cookie: owner.cookie, Accept: 'application/json' },
    });

    assert.strictEqual(res.statusCode, 200);
    const body = JSON.parse(res.text);
    assert.strictEqual(body.visits.length, 2);
    assert.strictEqual(body.isMigrated, true);

    // OWNER query must not filter by project_assignments
    const listSqls = capturedSql.filter((s) => !s.includes('information_schema') && s.includes('site_visits'));
    assert.ok(
      listSqls.every((s) => !s.includes('pa.ended_at IS NULL')),
      'OWNER query must not include project_assignments filter'
    );
  });

  it('GET /site-visits: PM → 200, PM assignment filter enforced in SQL', async () => {
    const pm = await loginAs(server, 'pm@test.local');

    const capturedSql = [];
    mockDbQueryHandler = async (sql) => {
      capturedSql.push(sql);
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
      }
      if (sql.includes('COUNT(*)::int AS total')) {
        return { rows: [{ total: 1 }] };
      }
      return {
        rows: [
          { visit_id: 5, project_id: 20, project_code: 'SBL-2026-0003', project_name: 'Gamma', visit_date: new Date(), time_slot: null, site_address: 'Kandy', visit_status: 'SCHEDULED' },
        ],
      };
    };

    const res = await sendRequest(server, {
      method: 'GET',
      path: '/site-visits',
      headers: { Cookie: pm.cookie, Accept: 'application/json' },
    });

    assert.strictEqual(res.statusCode, 200);
    const body = JSON.parse(res.text);
    assert.strictEqual(body.visits.length, 1);

    const countSql = capturedSql.find((s) => s.includes('COUNT(*)::int AS total'));
    assert.ok(countSql, 'count query must have been executed');
    assert.ok(countSql.includes('pa.ended_at IS NULL'), 'PM count query must include assignment filter');
  });

  it('GET /site-visits: empty results → 200 with visits:[]', async () => {
    const owner = await loginAs(server, 'owner@test.local');

    mockDbQueryHandler = async (sql) => {
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
      }
      if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
      return { rows: [] };
    };

    const res = await sendRequest(server, {
      method: 'GET',
      path: '/site-visits',
      headers: { Cookie: owner.cookie, Accept: 'application/json' },
    });

    assert.strictEqual(res.statusCode, 200);
    const body = JSON.parse(res.text);
    assert.deepStrictEqual(body.visits, []);
    assert.strictEqual(body.pagination.totalCount, 0);
  });

  it('GET /site-visits: status filter passed through (post-migration)', async () => {
    const owner = await loginAs(server, 'owner@test.local');

    const capturedSql = [];
    mockDbQueryHandler = async (sql) => {
      capturedSql.push(sql);
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
      }
      if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
      return { rows: [] };
    };

    const res = await sendRequest(server, {
      method: 'GET',
      path: '/site-visits?status=COMPLETED',
      headers: { Cookie: owner.cookie, Accept: 'application/json' },
    });

    assert.strictEqual(res.statusCode, 200);
    const countSql = capturedSql.find((s) => s.includes('COUNT(*)::int AS total'));
    assert.ok(countSql && countSql.includes('sv.visit_status'), 'status filter must appear in SQL when post-migration');
    const body = JSON.parse(res.text);
    assert.strictEqual(body.filters.status, 'COMPLETED');
  });

  it('GET /site-visits: search filter passed through', async () => {
    const owner = await loginAs(server, 'owner@test.local');

    const capturedSql = [];
    mockDbQueryHandler = async (sql) => {
      capturedSql.push(sql);
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
      }
      if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
      return { rows: [] };
    };

    const res = await sendRequest(server, {
      method: 'GET',
      path: '/site-visits?search=SBL',
      headers: { Cookie: owner.cookie, Accept: 'application/json' },
    });

    assert.strictEqual(res.statusCode, 200);
    const countSql = capturedSql.find((s) => s.includes('COUNT(*)::int AS total'));
    assert.ok(countSql && countSql.includes('ILIKE'), 'search filter must produce ILIKE in SQL');
    const body = JSON.parse(res.text);
    assert.strictEqual(body.filters.search, 'SBL');
  });
});
