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
const createdFiles = [];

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
    secret: 'designs_integration_test_secret_32_bytes',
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
const designService = require('../../src/services/designService');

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

  const nextCookie = postLogin.headers['set-cookie'] ? postLogin.headers['set-cookie'][0].split(';')[0] : cookie;
  const designsPage = await sendRequest(server, {
    method: 'GET',
    path: '/designs',
    headers: { Cookie: nextCookie, Accept: 'text/html' },
  });
  const designsCsrfMatch = /name="_csrf" value="([0-9a-f]{64})"/.exec(designsPage.text);
  return {
    cookie: nextCookie,
    csrf: designsCsrfMatch ? designsCsrfMatch[1] : csrf,
  };
}

function buildMultipartBody({ fields = {}, fileField = null, boundary = '----TestBoundary123456' }) {
  const parts = [];
  for (const [key, val] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`,
        'utf8'
      )
    );
  }
  if (fileField) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\nContent-Type: ${fileField.contentType}\r\n\r\n`,
        'utf8'
      )
    );
    parts.push(fileField.buffer);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    boundary,
    body: Buffer.concat(parts),
  };
}

describe('Design Management Routes Integration', () => {
  let server;

  before(async () => {
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  });

  after(async () => {
    for (const f of createdFiles.splice(0)) {
      try {
        await fs.promises.unlink(f);
      } catch (_err) {
        // ignore
      }
    }
    await new Promise((resolve) => server.close(resolve));
    if (originalDbCache) require.cache[databaseConfigPath] = originalDbCache;
    if (originalSessionCache) require.cache[sessionConfigPath] = originalSessionCache;
    if (originalAuthServiceCache) require.cache[authServicePath] = originalAuthServiceCache;
    if (originalAppCache) require.cache[appPath] = originalAppCache;
  });

  beforeEach(() => {
    mockDbQueryHandler = async (sql) => {
      if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
      return { rows: [] };
    };
  });

  it('redirects unauthenticated requests to /login', async () => {
    const res = await sendRequest(server, { method: 'GET', path: '/designs', headers: { Accept: 'text/html' } });
    assert.strictEqual(res.statusCode, 302);
    assert.strictEqual(res.headers.location, '/login');
  });

  it('denies ACCOUNTS user on all /designs routes with 403', async () => {
    const { cookie, csrf } = await loginAs(server, 'accounts@test.local');

    const getList = await sendRequest(server, {
      method: 'GET',
      path: '/designs',
      headers: { Cookie: cookie, Accept: 'text/html' },
    });
    assert.strictEqual(getList.statusCode, 403);

    const getDetail = await sendRequest(server, {
      method: 'GET',
      path: '/designs/1',
      headers: { Cookie: cookie, Accept: 'text/html' },
    });
    assert.strictEqual(getDetail.statusCode, 403);

    const getFile = await sendRequest(server, {
      method: 'GET',
      path: '/designs/1/file',
      headers: { Cookie: cookie, Accept: 'application/json' },
    });
    assert.strictEqual(getFile.statusCode, 403);

    const approveBody = new URLSearchParams({ _csrf: csrf }).toString();
    const postApprove = await sendRequest(server, {
      method: 'POST',
      path: '/designs/1/approve',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(approveBody),
        Accept: 'text/html',
      },
      body: approveBody,
    });
    assert.strictEqual(postApprove.statusCode, 403);
  });

  it('allows PM to submit a valid PNG design with multipart CSRF deferral and blocks PM from approving', async () => {
    const { cookie, csrf } = await loginAs(server, 'pm@test.local');

    mockDbQueryHandler = async (sql, params) => {
      if (sql.includes('FROM public.projects')) {
        return { rows: [{ project_id: 5, project_status: 'ACTIVE', stage_order: 3, stage_name: 'DESIGN' }] };
      }
      if (sql.includes('FROM public.project_assignments')) {
        return { rows: [{ ok: 1 }] };
      }
      if (sql.includes("IN ('PENDING', 'APPROVED')")) {
        return { rows: [] };
      }
      if (sql.includes('MAX(version_number)')) {
        return { rows: [{ next_version: 1 }] };
      }
      if (sql.includes('INSERT INTO public.design_versions')) {
        createdFiles.push(designService.resolveSafeStoragePath(params[4]));
        return {
          rows: [{ design_id: 77, project_id: 5, version_number: 1, approval_status: 'PENDING', created_at: new Date() }],
        };
      }
      if (sql.includes('capture_document_branding_snapshot')) {
        return { rows: [{ snapshot_id: 1 }] };
      }
      return { rows: [] };
    };

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const multipart = buildMultipartBody({
      fields: { _csrf: csrf, projectId: '5', designNotes: 'Initial mockup' },
      fileField: { name: 'designFile', filename: 'mockup.png', contentType: 'image/png', buffer: pngBytes },
    });

    const submitRes = await sendRequest(server, {
      method: 'POST',
      path: '/designs',
      headers: {
        Cookie: cookie,
        'Content-Type': `multipart/form-data; boundary=${multipart.boundary}`,
        'Content-Length': multipart.body.length,
        Accept: 'text/html',
      },
      body: multipart.body,
    });
    assert.strictEqual(submitRes.statusCode, 302);
    assert.strictEqual(submitRes.headers.location, '/designs/77');

    // PM cannot approve
    const approveBody = new URLSearchParams({ _csrf: csrf }).toString();
    const pmApprove = await sendRequest(server, {
      method: 'POST',
      path: '/designs/77/approve',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(approveBody),
        Accept: 'text/html',
      },
      body: approveBody,
    });
    assert.strictEqual(pmApprove.statusCode, 403);
  });

  it('allows OWNER to approve a pending design and blocks OWNER from submitting a design', async () => {
    const { cookie, csrf } = await loginAs(server, 'owner@test.local');

    mockDbQueryHandler = async (sql) => {
      if (sql.includes('FROM public.design_versions') && sql.includes('FOR UPDATE')) {
        return { rows: [{ design_id: 77, project_id: 5, version_number: 1, approval_status: 'PENDING' }] };
      }
      if (sql.includes('FROM public.projects p') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{ project_id: 5, project_status: 'ACTIVE', current_stage_id: 3, stage_order: 3, stage_name: 'DESIGN' }],
        };
      }
      if (sql.includes('FROM public.project_stages')) {
        return { rows: [{ stage_id: 4 }] };
      }
      return { rows: [] };
    };

    const approveBody = new URLSearchParams({ _csrf: csrf }).toString();
    const approveRes = await sendRequest(server, {
      method: 'POST',
      path: '/designs/77/approve',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(approveBody),
        Accept: 'text/html',
      },
      body: approveBody,
    });
    assert.strictEqual(approveRes.statusCode, 302);
    assert.strictEqual(approveRes.headers.location, '/designs/77');

    const multipart = buildMultipartBody({
      fields: { _csrf: csrf, projectId: '5' },
    });
    const ownerSubmit = await sendRequest(server, {
      method: 'POST',
      path: '/designs',
      headers: {
        Cookie: cookie,
        'Content-Type': `multipart/form-data; boundary=${multipart.boundary}`,
        'Content-Length': multipart.body.length,
        Accept: 'text/html',
      },
      body: multipart.body,
    });
    assert.strictEqual(ownerSubmit.statusCode, 403);
  });
});
