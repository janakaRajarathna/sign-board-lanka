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
    query: () => {
      throw new Error('Real DB must not be called in controller unit tests');
    },
    connect: () => {
      throw new Error('Real DB must not be called in controller unit tests');
    },
  },
};

const budgetServicePath = path.resolve(__dirname, '../../src/services/budgetService.js');
delete require.cache[budgetServicePath];
const realBudgetService = require('../../src/services/budgetService');

let mockCreateDraftBudget = async () => ({ budgetId: 50, versionNumber: 1, approvalStatus: 'DRAFT' });
let mockAddBudgetItem = async () => ({ budgetItemId: 1, itemName: 'Test', totalCost: 100 });
let mockUpdateBudgetItem = async () => ({ budgetItemId: 1, itemName: 'Updated', totalCost: 200 });
let mockDeleteBudgetItem = async () => ({ budgetId: 50, deletedBudgetItemId: 1 });
let mockSubmitBudget = async () => ({ budgetId: 50, approvalStatus: 'PENDING' });
let mockApproveBudget = async () => ({ budgetId: 50, approvalStatus: 'APPROVED' });
let mockRequestBudgetRevision = async () => ({ budgetId: 50, approvalStatus: 'REJECTED', revisionReason: 'Fix' });

require.cache[budgetServicePath] = {
  id: budgetServicePath,
  filename: budgetServicePath,
  loaded: true,
  exports: {
    ...realBudgetService,
    createDraftBudget: async (...args) => mockCreateDraftBudget(...args),
    addBudgetItem: async (...args) => mockAddBudgetItem(...args),
    updateBudgetItem: async (...args) => mockUpdateBudgetItem(...args),
    deleteBudgetItem: async (...args) => mockDeleteBudgetItem(...args),
    submitBudget: async (...args) => mockSubmitBudget(...args),
    approveBudget: async (...args) => mockApproveBudget(...args),
    requestBudgetRevision: async (...args) => mockRequestBudgetRevision(...args),
  },
};

const controllerPath = path.resolve(__dirname, '../../src/controllers/budgetController.js');
delete require.cache[controllerPath];
const budgetController = require('../../src/controllers/budgetController');

function createMockReq({ role = 'ACCOUNTS', userId = '7', body = {}, params = {}, acceptsHtml = false } = {}) {
  return {
    session: { user: { userId, role, fullName: 'Test Actor' } },
    body,
    params,
    accepts: () => acceptsHtml,
  };
}

function createMockRes() {
  return {
    statusCode: 200,
    _json: null,
    _redirect: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this._json = data;
      return this;
    },
    redirect(url) {
      this._redirect = url;
      return this;
    },
    type() {
      return this;
    },
    send() {
      return this;
    },
  };
}

describe('budgetController Phase 2 handlers', () => {
  beforeEach(() => {
    mockCreateDraftBudget = async () => ({ budgetId: 50, versionNumber: 1, approvalStatus: 'DRAFT' });
    mockAddBudgetItem = async () => ({ budgetItemId: 1, itemName: 'Test', totalCost: 100 });
    mockUpdateBudgetItem = async () => ({ budgetItemId: 1, itemName: 'Updated', totalCost: 200 });
    mockDeleteBudgetItem = async () => ({ budgetId: 50, deletedBudgetItemId: 1 });
    mockSubmitBudget = async () => ({ budgetId: 50, approvalStatus: 'PENDING' });
    mockApproveBudget = async () => ({ budgetId: 50, approvalStatus: 'APPROVED' });
    mockRequestBudgetRevision = async () => ({ budgetId: 50, approvalStatus: 'REJECTED', revisionReason: 'Fix' });
  });

  it('uses req.session.user.userId exclusively and ignores client-supplied actor/role/status/total fields', async () => {
    let capturedCreateArgs = null;
    mockCreateDraftBudget = async (args) => {
      capturedCreateArgs = args;
      return { budgetId: 50, versionNumber: 1, approvalStatus: 'DRAFT' };
    };

    const req = createMockReq({
      role: 'ACCOUNTS',
      userId: '7',
      body: { projectId: '5', userId: '999', role: 'OWNER', preparedBy: '999', approvalStatus: 'APPROVED' },
    });
    const res = createMockRes();
    await budgetController.postCreateBudget(req, res, (err) => {
      if (err) throw err;
    });

    assert.strictEqual(res.statusCode, 201);
    assert.strictEqual(capturedCreateArgs.userId, '7');
    assert.strictEqual(capturedCreateArgs.role, 'ACCOUNTS');
    assert.strictEqual(capturedCreateArgs.preparedBy, undefined);
    assert.strictEqual(capturedCreateArgs.approvalStatus, undefined);

    let capturedUpdateArgs = null;
    mockUpdateBudgetItem = async (args) => {
      capturedUpdateArgs = args;
      return { budgetItemId: 1, itemName: 'Updated', totalCost: 200 };
    };
    const updReq = createMockReq({
      role: 'ACCOUNTS',
      userId: '7',
      params: { budgetId: '50', itemId: '1' },
      body: {
        itemName: 'Updated',
        category: 'Materials',
        quantity: '2',
        unitCost: '100',
        totalCost: '999999',
        userId: '1',
        role: 'OWNER',
      },
    });
    const updRes = createMockRes();
    await budgetController.postUpdateBudgetItem(updReq, updRes, (err) => {
      if (err) throw err;
    });
    assert.strictEqual(updRes.statusCode, 200);
    assert.strictEqual(capturedUpdateArgs.userId, '7');
    assert.strictEqual(capturedUpdateArgs.role, 'ACCOUNTS');
    assert.strictEqual(capturedUpdateArgs.totalCost, undefined);
  });

  it('handles postUpdateBudgetItem, postDeleteBudgetItem, and postSubmitBudget', async () => {
    const updReq = createMockReq({
      role: 'ACCOUNTS',
      userId: '7',
      params: { budgetId: '50', itemId: '1' },
      body: { itemName: 'Steel', category: 'Materials', quantity: '2', unitCost: '100' },
      acceptsHtml: true,
    });
    const updRes = createMockRes();
    await budgetController.postUpdateBudgetItem(updReq, updRes, (err) => {
      if (err) throw err;
    });
    assert.strictEqual(updRes._redirect, '/budgets/50');

    const delReq = createMockReq({
      role: 'ACCOUNTS',
      userId: '7',
      params: { budgetId: '50', itemId: '1' },
      acceptsHtml: true,
    });
    const delRes = createMockRes();
    await budgetController.postDeleteBudgetItem(delReq, delRes, (err) => {
      if (err) throw err;
    });
    assert.strictEqual(delRes._redirect, '/budgets/50');

    const subReq = createMockReq({
      role: 'ACCOUNTS',
      userId: '7',
      params: { budgetId: '50' },
      acceptsHtml: true,
    });
    const subRes = createMockRes();
    await budgetController.postSubmitBudget(subReq, subRes, (err) => {
      if (err) throw err;
    });
    assert.strictEqual(subRes._redirect, '/budgets/50');
  });

  it('allows OWNER to approve and request revision, and denies ACCOUNTS/PM with 403', async () => {
    const ownerApproveReq = createMockReq({ role: 'OWNER', userId: '1', params: { budgetId: '50' } });
    const ownerApproveRes = createMockRes();
    await budgetController.postApproveBudget(ownerApproveReq, ownerApproveRes, (err) => {
      if (err) throw err;
    });
    assert.strictEqual(ownerApproveRes.statusCode, 200);
    assert.strictEqual(ownerApproveRes._json.budget.approvalStatus, 'APPROVED');

    const ownerRevReq = createMockReq({
      role: 'OWNER',
      userId: '1',
      params: { budgetId: '50' },
      body: { revisionReason: 'Update steel cost' },
    });
    const ownerRevRes = createMockRes();
    await budgetController.postRequestBudgetRevision(ownerRevReq, ownerRevRes, (err) => {
      if (err) throw err;
    });
    assert.strictEqual(ownerRevRes.statusCode, 200);
    assert.strictEqual(ownerRevRes._json.budget.approvalStatus, 'REJECTED');

    for (const badRole of ['ACCOUNTS', 'PROJECT_MANAGER']) {
      const approveReq = createMockReq({ role: badRole, userId: '7', params: { budgetId: '50' } });
      const approveRes = createMockRes();
      await budgetController.postApproveBudget(approveReq, approveRes, () => {});
      assert.strictEqual(approveRes.statusCode, 403);

      const revReq = createMockReq({
        role: badRole,
        userId: '7',
        params: { budgetId: '50' },
        body: { revisionReason: 'No' },
      });
      const revRes = createMockRes();
      await budgetController.postRequestBudgetRevision(revReq, revRes, () => {});
      assert.strictEqual(revRes.statusCode, 403);
    }
  });

  it('redirects HTML requests on successful Phase 2 mutations and returns 4xx JSON on BudgetError', async () => {
    const htmlReq = createMockReq({
      role: 'ACCOUNTS',
      userId: '7',
      acceptsHtml: true,
      body: { projectId: '5' },
    });
    const htmlRes = createMockRes();
    await budgetController.postCreateBudget(htmlReq, htmlRes, (err) => {
      if (err) throw err;
    });
    assert.strictEqual(htmlRes._redirect, '/budgets/50');

    mockAddBudgetItem = async () => {
      throw new realBudgetService.BudgetError('Invalid item', {
        statusCode: 400,
        fieldErrors: { itemName: 'Item name is required.' },
      });
    };
    const errReq = createMockReq({
      role: 'ACCOUNTS',
      userId: '7',
      params: { budgetId: '50' },
      body: {},
    });
    const errRes = createMockRes();
    await budgetController.postAddBudgetItem(errReq, errRes, () => {});
    assert.strictEqual(errRes.statusCode, 400);
    assert.strictEqual(errRes._json.fieldErrors.itemName, 'Item name is required.');
  });
});
