'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

// ── Mock database ──────────────────────────────────────────────────────────
const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: () => {
      throw new Error('Real DB must not be called in controller unit tests');
    },
  },
};

// ── Mock customerService before requiring customerController ───────────────
const customerServicePath = path.resolve(__dirname, '../../src/services/customerService.js');

let mockListCustomers = async () => ({
  customers: [],
  pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
  filters: { search: '', status: 'ACTIVE' },
});
let mockGetCustomerDetails = async () => null;

require.cache[customerServicePath] = {
  id: customerServicePath,
  filename: customerServicePath,
  loaded: true,
  exports: {
    listCustomers: async (...args) => mockListCustomers(...args),
    getCustomerDetails: async (...args) => mockGetCustomerDetails(...args),
  },
};

const customerController = require('../../src/controllers/customerController');

function createMockRequest({ role = 'OWNER', userId = '1', query = {}, params = {}, acceptsHtml = true } = {}) {
  return {
    session: { user: { userId, role, fullName: 'Owner User' } },
    query,
    params,
    accepts: () => acceptsHtml,
  };
}

function createMockResponse() {
  return {
    statusCode: 200,
    _view: null,
    _locals: null,
    _json: null,
    _sent: null,
    headersSent: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    render(view, locals) {
      this._view = view;
      this._locals = locals;
    },
    json(data) {
      this._json = data;
      return this;
    },
    type() {
      return this;
    },
    send(body) {
      this._sent = body;
      return this;
    },
  };
}

describe('customerController.getCustomers', () => {
  beforeEach(() => {
    mockListCustomers = async () => ({
      customers: [],
      pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
      filters: { search: '', status: 'ACTIVE' },
    });
  });

  it('denies PROJECT_MANAGER, ACCOUNTS, and missing session user with 403', async () => {
    let called = false;
    mockListCustomers = async () => {
      called = true;
      return {};
    };

    for (const role of ['PROJECT_MANAGER', 'ACCOUNTS']) {
      const req = createMockRequest({ role, userId: '2' });
      const res = createMockResponse();
      await customerController.getCustomers(req, res, () => {});
      assert.strictEqual(res.statusCode, 403);
      assert.strictEqual(called, false);
    }

    const noUserReq = createMockRequest();
    noUserReq.session = {};
    const noUserRes = createMockResponse();
    await customerController.getCustomers(noUserReq, noUserRes, () => {});
    assert.strictEqual(noUserRes.statusCode, 403);
  });

  it('renders customers/index for OWNER with default ACTIVE filter and pageSize 15', async () => {
    let capturedArgs = null;
    mockListCustomers = async (args) => {
      capturedArgs = args;
      return {
        customers: [
          {
            customerId: 1,
            fullName: 'Lanka Signs',
            email: 'info@lankasigns.lk',
            phone: '0112345678',
            isActive: true,
            projectCount: 2,
          },
        ],
        pagination: { page: 1, pageSize: 15, totalCount: 1, totalPages: 1 },
        filters: { search: '', status: 'ACTIVE' },
      };
    };

    const req = createMockRequest({ role: 'OWNER' });
    const res = createMockResponse();
    await customerController.getCustomers(req, res, (err) => { if (err) throw err; });

    assert.strictEqual(res._view, 'customers/index');
    assert.strictEqual(capturedArgs.status, 'ACTIVE');
    assert.strictEqual(capturedArgs.page, 1);
    assert.strictEqual(capturedArgs.pageSize, 15);
    assert.strictEqual(res._locals.data.customers.length, 1);
    assert.ok(typeof res._locals.csrfToken === 'string');
  });

  it('passes search, INACTIVE/ALL status, and clamped pagination to service', async () => {
    let capturedArgs = null;
    mockListCustomers = async (args) => {
      capturedArgs = args;
      return {
        customers: [],
        pagination: { page: 2, pageSize: 100, totalCount: 0, totalPages: 1 },
        filters: { search: 'colombo', status: 'INACTIVE' },
      };
    };

    const req = createMockRequest({
      role: 'OWNER',
      query: { search: '  colombo ', status: 'inactive', page: '2', pageSize: '250' },
    });
    const res = createMockResponse();
    await customerController.getCustomers(req, res, (err) => { if (err) throw err; });

    assert.strictEqual(capturedArgs.search, 'colombo');
    assert.strictEqual(capturedArgs.status, 'INACTIVE');
    assert.strictEqual(capturedArgs.page, 2);
    assert.strictEqual(capturedArgs.pageSize, 100);
  });

  it('forwards service errors to next(err)', async () => {
    const dbErr = new Error('DB failure');
    mockListCustomers = async () => { throw dbErr; };

    const req = createMockRequest({ role: 'OWNER' });
    const res = createMockResponse();
    let caught = null;
    await customerController.getCustomers(req, res, (err) => { caught = err; });
    assert.strictEqual(caught, dbErr);
  });
});

describe('customerController.getCustomerDetails', () => {
  beforeEach(() => {
    mockGetCustomerDetails = async () => null;
  });

  it('denies non-OWNER roles with 403', async () => {
    let called = false;
    mockGetCustomerDetails = async () => {
      called = true;
      return null;
    };

    const req = createMockRequest({ role: 'ACCOUNTS', params: { customerId: '1' } });
    const res = createMockResponse();
    await customerController.getCustomerDetails(req, res, () => {});
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(called, false);
  });

  it('returns 400 for invalid customerId', async () => {
    for (const badId of ['abc', '0', '-1', '12.5']) {
      const req = createMockRequest({ role: 'OWNER', params: { customerId: badId } });
      const res = createMockResponse();
      let caught = null;
      await customerController.getCustomerDetails(req, res, (err) => { caught = err; });
      assert.ok(caught, `Expected error for customerId=${badId}`);
      assert.strictEqual(caught.statusCode, 400);
    }
  });

  it('returns 404 when customer is not found', async () => {
    const req = createMockRequest({ role: 'OWNER', params: { customerId: '404' } });
    const res = createMockResponse();
    let caught = null;
    await customerController.getCustomerDetails(req, res, (err) => { caught = err; });
    assert.ok(caught);
    assert.strictEqual(caught.statusCode, 404);
  });

  it('renders customers/details for OWNER when customer exists', async () => {
    mockGetCustomerDetails = async (id) => ({
      customer: {
        customerId: id,
        fullName: 'Dialog Axiata PLC',
        email: 'signs@dialog.lk',
        phone: '+94117100100',
        address: '475 Union Place, Colombo 02',
        isActive: true,
      },
      projects: [
        {
          projectId: 55,
          projectCode: 'SBL-2026-0055',
          projectName: 'Flagship Pylon',
          projectStatus: 'COMPLETED',
          createdAt: new Date('2026-01-10T00:00:00Z'),
          stageId: 9,
          stageOrder: 9,
          stageName: 'HANDOVER',
        },
      ],
    });

    const req = createMockRequest({ role: 'OWNER', params: { customerId: '9' } });
    const res = createMockResponse();
    await customerController.getCustomerDetails(req, res, (err) => { if (err) throw err; });

    assert.strictEqual(res._view, 'customers/details');
    assert.strictEqual(res._locals.customer.customerId, 9);
    assert.strictEqual(res._locals.projects.length, 1);
    assert.ok(typeof res._locals.csrfToken === 'string');
  });
});

describe('Customer EJS views rendering & XSS escaping', () => {
  const viewsDir = path.resolve(__dirname, '../../views');
  const ownerUser = { userId: 1, role: 'OWNER', fullName: 'Owner User' };

  it('renders views/customers/index.ejs with pagination filter preservation and XSS escaping', async () => {
    const html = await ejs.renderFile(path.join(viewsDir, 'customers/index.ejs'), {
      user: ownerUser,
      csrfToken: 'tok-123',
      data: {
        customers: [
          {
            customerId: 12,
            fullName: '<script>alert(1)</script>',
            email: 'xss@example.com',
            phone: '0770000000',
            isActive: false,
            projectCount: 4,
          },
        ],
        pagination: { page: 2, pageSize: 15, totalCount: 35, totalPages: 3 },
        filters: { search: 'acme&co', status: 'INACTIVE' },
      },
    });

    assert.ok(!html.includes('<script>alert(1)</script>'), 'Must HTML-escape customer name');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('href="/customers/12"'));
    assert.ok(html.includes('INACTIVE'));
    assert.ok(html.includes('href="/customers?search=acme%26co&amp;status=INACTIVE&amp;page=1"'));
    assert.ok(html.includes('href="/customers?search=acme%26co&amp;status=INACTIVE&amp;page=3"'));
  });

  it('renders views/customers/details.ejs with project links and empty state', async () => {
    const withProjectsHtml = await ejs.renderFile(path.join(viewsDir, 'customers/details.ejs'), {
      user: ownerUser,
      csrfToken: 'tok-123',
      customer: {
        customerId: 5,
        fullName: 'Ceylon Tea Co',
        email: 'tea@ceylon.lk',
        phone: '0112223334',
        address: 'Colombo 07',
        isActive: true,
      },
      projects: [
        {
          projectId: 88,
          projectCode: 'SBL-2025-0088',
          projectName: '<img src=x onerror=alert(1)>',
          projectStatus: 'CANCELLED',
          createdAt: new Date('2025-11-05T00:00:00Z'),
          stageId: 3,
          stageOrder: 3,
          stageName: 'DESIGN',
        },
      ],
    });

    assert.ok(withProjectsHtml.includes('href="/projects/88"'));
    assert.ok(withProjectsHtml.includes('SBL-2025-0088'));
    assert.ok(withProjectsHtml.includes('CANCELLED'));
    assert.ok(!withProjectsHtml.includes('<img src=x onerror=alert(1)>'));

    const emptyHtml = await ejs.renderFile(path.join(viewsDir, 'customers/details.ejs'), {
      user: ownerUser,
      csrfToken: 'tok-123',
      customer: {
        customerId: 6,
        fullName: 'New Customer',
        email: null,
        phone: null,
        address: null,
        isActive: true,
      },
      projects: [],
    });

    assert.ok(emptyHtml.includes('This customer has no associated projects yet.'));
  });
});
