'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: () => { throw new Error('Real DB must not be called in controller unit tests'); },
  },
};

const budgetServicePath = path.resolve(__dirname, '../../src/services/budgetService.js');
let mockListBudgets = async () => ({
  budgets: [],
  pagination: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 },
  filters: { search: '', status: '' },
});
let mockGetBudgetDetails = async () => null;

require.cache[budgetServicePath] = {
  id: budgetServicePath,
  filename: budgetServicePath,
  loaded: true,
  exports: {
    parsePositiveInteger: (v) => {
      if (typeof v === 'number') return Number.isInteger(v) && v > 0 ? v : null;
      if (typeof v === 'string') {
        const t = v.trim();
        const n = Number(t);
        return /^\d+$/.test(t) && n > 0 ? n : null;
      }
      return null;
    },
    listBudgets: async (...args) => mockListBudgets(...args),
    getBudgetDetails: async (...args) => mockGetBudgetDetails(...args),
  },
};

const budgetController = require('../../src/controllers/budgetController');

function createMockRequest({ role = 'ACCOUNTS', userId = '3', query = {}, params = {}, acceptsHtml = true } = {}) {
  return {
    session: { user: { userId, role, fullName: 'Test User' } },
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
    status(code) { this.statusCode = code; return this; },
    render(view, locals) { this._view = view; this._locals = locals; },
    json(data) { this._json = data; },
    type() { return this; },
    send() { return this; },
  };
}

describe('budgetController.getBudgets', () => {
  beforeEach(() => {
    mockListBudgets = async () => ({
      budgets: [],
      pagination: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 },
      filters: { search: '', status: '' },
    });
  });

  it('allows PROJECT_MANAGER read-only access and denies missing session user with 403', async () => {
    let capturedArgs = null;
    mockListBudgets = async (args) => { capturedArgs = args; return {}; };

    const pmReq = createMockRequest({ role: 'PROJECT_MANAGER', userId: '2' });
    const pmRes = createMockResponse();
    await budgetController.getBudgets(pmReq, pmRes, () => {});
    assert.strictEqual(pmRes.statusCode, 200);
    assert.strictEqual(capturedArgs.role, 'PROJECT_MANAGER');
    assert.strictEqual(capturedArgs.userId, '2');

    const noUserReq = createMockRequest();
    noUserReq.session = {};
    const noUserRes = createMockResponse();
    await budgetController.getBudgets(noUserReq, noUserRes, () => {});
    assert.strictEqual(noUserRes.statusCode, 403);
  });

  it('renders budgets/index for ACCOUNTS and OWNER and sanitizes invalid status filter', async () => {
    let capturedArgs = null;
    mockListBudgets = async (args) => {
      capturedArgs = args;
      return {
        budgets: [],
        pagination: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 },
        filters: { search: 'SBL', status: '' },
      };
    };

    const req = createMockRequest({ role: 'ACCOUNTS', userId: '3', query: { search: 'SBL', status: 'BOGUS' } });
    const res = createMockResponse();
    await budgetController.getBudgets(req, res, (err) => { if (err) throw err; });

    assert.strictEqual(res._view, 'budgets/index');
    assert.strictEqual(capturedArgs.role, 'ACCOUNTS');
    assert.strictEqual(capturedArgs.status, '');
    assert.deepStrictEqual(res._locals.formValues, {});
    assert.ok(typeof res._locals.csrfToken === 'string');
  });

  it('prepopulates formValues.projectId when query.projectId is a valid positive integer and ignores invalid values', async () => {
    const validReq = createMockRequest({ role: 'ACCOUNTS', userId: '3', query: { projectId: '104' } });
    const validRes = createMockResponse();
    await budgetController.getBudgets(validReq, validRes, (err) => { if (err) throw err; });

    assert.strictEqual(validRes._view, 'budgets/index');
    assert.deepStrictEqual(validRes._locals.formValues, { projectId: '104' });

    const invalidReq = createMockRequest({ role: 'ACCOUNTS', userId: '3', query: { projectId: 'abc' } });
    const invalidRes = createMockResponse();
    await budgetController.getBudgets(invalidReq, invalidRes, (err) => { if (err) throw err; });

    assert.deepStrictEqual(invalidRes._locals.formValues, {});
  });

  it('forwards service errors to next(err)', async () => {
    const dbErr = new Error('DB failure');
    mockListBudgets = async () => { throw dbErr; };

    const req = createMockRequest({ role: 'OWNER', userId: '1' });
    const res = createMockResponse();
    let caught = null;
    await budgetController.getBudgets(req, res, (err) => { caught = err; });
    assert.strictEqual(caught, dbErr);
  });
});

describe('budgetController.getBudgetDetails', () => {
  beforeEach(() => {
    mockGetBudgetDetails = async () => null;
  });

  it('returns 400 for invalid budgetId', async () => {
    const req = createMockRequest({ role: 'OWNER', params: { budgetId: 'abc' } });
    const res = createMockResponse();
    let caught = null;
    await budgetController.getBudgetDetails(req, res, (err) => { caught = err; });
    assert.ok(caught);
    assert.strictEqual(caught.statusCode, 400);
  });

  it('returns 404 when budget is not found', async () => {
    const req = createMockRequest({ role: 'ACCOUNTS', params: { budgetId: '99' } });
    const res = createMockResponse();
    let caught = null;
    await budgetController.getBudgetDetails(req, res, (err) => { caught = err; });
    assert.ok(caught);
    assert.strictEqual(caught.statusCode, 404);
  });

  it('renders budgets/detail for OWNER and ACCOUNTS when budget exists', async () => {
    const sampleBudget = {
      budgetId: 12,
      versionNumber: 1,
      approvalStatus: 'PENDING',
      totalCost: 50000,
      project: { projectId: 5, projectCode: 'SBL-2026-0005', projectName: 'Test Sign', projectStatus: 'ACTIVE' },
      customer: { customerId: 3, fullName: 'Customer A' },
      stage: { stageId: 4, stageOrder: 4, stageName: 'BUDGET_AND_QUOTATION' },
      design: { designId: 8, versionNumber: 1, approvalStatus: 'APPROVED' },
      items: [],
    };
    mockGetBudgetDetails = async () => sampleBudget;

    const req = createMockRequest({ role: 'OWNER', params: { budgetId: '12' } });
    const res = createMockResponse();
    await budgetController.getBudgetDetails(req, res, (err) => { if (err) throw err; });

    assert.strictEqual(res._view, 'budgets/detail');
    assert.strictEqual(res._locals.budget.budgetId, 12);
    assert.ok(typeof res._locals.csrfToken === 'string');
  });
});
