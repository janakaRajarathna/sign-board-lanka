'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
const originalDbCache = require.cache[databaseConfigPath];

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async () => ({ rows: [] }),
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  },
};

const invoiceController = require('../../src/controllers/invoiceController');
const paymentController = require('../../src/controllers/paymentController');
const productionApprovalController = require('../../src/controllers/productionApprovalController');
const financeQueryService = require('../../src/services/financeQueryService');
const paymentService = require('../../src/services/paymentService');
const paymentReversalService = require('../../src/services/paymentReversalService');
const invoiceService = require('../../src/services/invoiceService');
const productionApprovalService = require('../../src/services/productionApprovalService');
const { FinanceError } = require('../../src/services/financeFoundationService');

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    redirectUrl: null,
    renderView: null,
    renderData: null,
    contentType: null,
    status(code) { this.statusCode = code; return this; },
    type(t) { this.contentType = t; return this; },
    json(obj) { this.body = obj; return this; },
    send(txt) { this.body = txt; return this; },
    redirect(url) { this.redirectUrl = url; return this; },
    render(view, data) { this.renderView = view; this.renderData = data; return this; },
  };
  return res;
}

function createMockReq({ sessionUser = null, acceptsHtml = false, params = {}, query = {}, body = {} } = {}) {
  return {
    session: {
      user: sessionUser,
      csrfToken: 'a'.repeat(64),
    },
    params,
    query,
    body,
    accepts(type) {
      if (type === 'html') return acceptsHtml;
      return true;
    },
  };
}

describe('Finance Batch 4 Controllers - Consolidated Audit Unit Tests', () => {
  const origQuery = { ...financeQueryService };
  const origCreatePayment = paymentService.createPayment;
  const origReviewReversal = paymentReversalService.reviewPaymentReversal;
  const origCreateInvoice = invoiceService.createFinalInvoice;
  const origCreateApproval = productionApprovalService.createProductionApproval;

  beforeEach(() => {
    Object.assign(financeQueryService, origQuery);
    paymentService.createPayment = origCreatePayment;
    paymentReversalService.reviewPaymentReversal = origReviewReversal;
    invoiceService.createFinalInvoice = origCreateInvoice;
    productionApprovalService.createProductionApproval = origCreateApproval;
  });

  after(() => {
    Object.assign(financeQueryService, origQuery);
    paymentService.createPayment = origCreatePayment;
    paymentReversalService.reviewPaymentReversal = origReviewReversal;
    invoiceService.createFinalInvoice = origCreateInvoice;
    productionApprovalService.createProductionApproval = origCreateApproval;
    if (originalDbCache) require.cache[databaseConfigPath] = originalDbCache;
  });

  it('returns 401 for missing or invalid authenticated session identity across all 3 controllers', async () => {
    const invalidUsers = [null, {}, { userId: '0', role: 'OWNER' }, { userId: 1, role: 'INVALID' }];
    for (const u of invalidUsers) {
      for (const acceptsHtml of [false, true]) {
        const res1 = createMockRes();
        await invoiceController.getInvoices(createMockReq({ sessionUser: u, acceptsHtml }), res1, () => {});
        assert.strictEqual(res1.statusCode, 401);

        const res2 = createMockRes();
        await paymentController.getPayments(createMockReq({ sessionUser: u, acceptsHtml }), res2, () => {});
        assert.strictEqual(res2.statusCode, 401);

        const res3 = createMockRes();
        await productionApprovalController.getProductionApprovals(createMockReq({ sessionUser: u, acceptsHtml }), res3, () => {});
        assert.strictEqual(res3.statusCode, 401);
      }
    }
  });

  it('returns 403 for insufficient role across controllers', async () => {
    const pm = { userId: 2, role: 'PROJECT_MANAGER', fullName: 'PM' };
    const accounts = { userId: 3, role: 'ACCOUNTS', fullName: 'Accounts' };

    const r1 = createMockRes();
    await invoiceController.postCreateInvoice(createMockReq({ sessionUser: pm }), r1, () => {});
    assert.strictEqual(r1.statusCode, 403);

    const r2 = createMockRes();
    await paymentController.postApproveReversal(createMockReq({ sessionUser: accounts, params: { paymentId: '1' } }), r2, () => {});
    assert.strictEqual(r2.statusCode, 403);

    const r3 = createMockRes();
    await productionApprovalController.postCreateProductionApproval(createMockReq({ sessionUser: accounts, params: { projectId: '1' } }), r3, () => {});
    assert.strictEqual(r3.statusCode, 403);
  });

  it('preserves valid UUID v4 idempotencyKey on validation error and does not silently replace invalid submitted keys', async () => {
    const validUuid = '11111111-2222-4333-8444-555555555555';
    const user = { userId: 3, role: 'ACCOUNTS', fullName: 'Accounts' };

    financeQueryService.listPayments = async () => ({ payments: [], filters: {}, pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 } });
    financeQueryService.listEligibleProjectsForPayment = async () => [];
    paymentService.createPayment = async () => {
      throw new FinanceError('Validation failed', { statusCode: 400, fieldErrors: { amount: 'Invalid' } });
    };

    const resValid = createMockRes();
    await paymentController.postCreatePayment(
      createMockReq({ sessionUser: user, acceptsHtml: true, body: { idempotencyKey: validUuid, amount: '0' } }),
      resValid,
      () => {}
    );
    assert.strictEqual(resValid.statusCode, 400);
    assert.strictEqual(resValid.renderData.idempotencyKey, validUuid);

    const resInvalid = createMockRes();
    await paymentController.postCreatePayment(
      createMockReq({ sessionUser: user, acceptsHtml: true, body: { idempotencyKey: 'bad-key', amount: '100' } }),
      resInvalid,
      () => {}
    );
    assert.strictEqual(resInvalid.statusCode, 400);
    assert.strictEqual(resInvalid.renderData.idempotencyKey, '');
  });

  it('preserves original FinanceError status and message when secondary query fails during HTML error rendering', async () => {
    const owner = { userId: 1, role: 'OWNER', fullName: 'Owner' };

    // Invoice controller secondary failure
    invoiceService.createFinalInvoice = async () => {
      throw new FinanceError('Installations not verified.', { statusCode: 409 });
    };
    financeQueryService.listInvoices = async () => {
      throw new Error('DB connection lost');
    };
    const invRes = createMockRes();
    let nextCalled = false;
    await invoiceController.postCreateInvoice(
      createMockReq({ sessionUser: owner, acceptsHtml: true, body: { projectId: '10' } }),
      invRes,
      () => { nextCalled = true; }
    );
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(invRes.statusCode, 409);
    assert.ok(invRes.body.includes('Installations not verified.'));

    // Payment controller secondary failure
    paymentService.createPayment = async () => {
      throw new FinanceError('Payment exceeds limit.', { statusCode: 400 });
    };
    financeQueryService.listPayments = async () => {
      throw new Error('DB connection lost');
    };
    const payRes = createMockRes();
    await paymentController.postCreatePayment(
      createMockReq({ sessionUser: owner, acceptsHtml: true, body: { projectId: '10' } }),
      payRes,
      () => { nextCalled = true; }
    );
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(payRes.statusCode, 400);
    assert.ok(payRes.body.includes('Payment exceeds limit.'));

    // Production approval controller secondary failure
    productionApprovalService.createProductionApproval = async () => {
      throw new FinanceError('Duplicate approval.', { statusCode: 409 });
    };
    financeQueryService.listProductionApprovalCandidates = async () => {
      throw new Error('DB connection lost');
    };
    const appRes = createMockRes();
    await productionApprovalController.postCreateProductionApproval(
      createMockReq({ sessionUser: owner, acceptsHtml: true, params: { projectId: '10' }, body: { reason: 'Test' } }),
      appRes,
      () => { nextCalled = true; }
    );
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(appRes.statusCode, 409);
    assert.ok(appRes.body.includes('Duplicate approval.'));
  });

  it('handles concurrent reversal-review conflicts (409) consistently in JSON and HTML', async () => {
    const owner = { userId: 1, role: 'OWNER', fullName: 'Owner' };
    financeQueryService.getPaymentDetails = async () => ({
      paymentId: 55,
      projectId: 10,
      pendingReversal: { reversalId: 77 },
      reversals: [{ reversalId: 77, reversalStatus: 'PENDING' }],
    });
    paymentReversalService.reviewPaymentReversal = async () => {
      throw new FinanceError('Payment reversal is already APPROVED and cannot be reviewed.', { statusCode: 409 });
    };

    const jsonRes = createMockRes();
    await paymentController.postApproveReversal(
      createMockReq({ sessionUser: owner, acceptsHtml: false, params: { paymentId: '55' }, body: {} }),
      jsonRes,
      () => {}
    );
    assert.strictEqual(jsonRes.statusCode, 409);
    assert.match(jsonRes.body.error, /already APPROVED/);

    const htmlRes = createMockRes();
    await paymentController.postApproveReversal(
      createMockReq({ sessionUser: owner, acceptsHtml: true, params: { paymentId: '55' }, body: {} }),
      htmlRes,
      () => {}
    );
    assert.strictEqual(htmlRes.statusCode, 409);
    assert.strictEqual(htmlRes.renderView, 'payments/detail');
    assert.match(htmlRes.renderData.reversalError, /already APPROVED/);
  });

  it('validates invalid and missing IDs consistently in JSON and HTML', async () => {
    const owner = { userId: 1, role: 'OWNER', fullName: 'Owner' };

    // Invalid invoiceId -> 400
    const badInvJson = createMockRes();
    await invoiceController.getInvoiceDetails(createMockReq({ sessionUser: owner, acceptsHtml: false, params: { invoiceId: 'abc' } }), badInvJson, () => {});
    assert.strictEqual(badInvJson.statusCode, 400);

    let htmlErr = null;
    await invoiceController.getInvoiceDetails(
      createMockReq({ sessionUser: owner, acceptsHtml: true, params: { invoiceId: 'abc' } }),
      createMockRes(),
      (err) => { htmlErr = err; }
    );
    assert.strictEqual(htmlErr.statusCode, 400);

    // Missing invoice -> 404
    financeQueryService.getInvoiceDetails = async () => null;
    const missInvJson = createMockRes();
    await invoiceController.getInvoiceDetails(createMockReq({ sessionUser: owner, acceptsHtml: false, params: { invoiceId: '999' } }), missInvJson, () => {});
    assert.strictEqual(missInvJson.statusCode, 404);

    // Invalid projectId in productionApprovalController -> 400
    const badProjJson = createMockRes();
    await productionApprovalController.postCreateProductionApproval(
      createMockReq({ sessionUser: owner, acceptsHtml: false, params: { projectId: '0' }, body: { reason: 'ok' } }),
      badProjJson,
      () => {}
    );
    assert.strictEqual(badProjJson.statusCode, 400);
  });
});
