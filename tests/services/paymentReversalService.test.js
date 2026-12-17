'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const dbPath = path.resolve(__dirname, '../../src/config/database.js');
let mockQuery = async () => ({ rows: [] });
let mockClientQuery = async () => ({ rows: [] });
let mockClientReleased = false;

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQuery(...args),
    connect: async () => {
      mockClientReleased = false;
      return {
        query: async (...args) => mockClientQuery(...args),
        release: () => {
          mockClientReleased = true;
        },
      };
    },
  },
};

const paymentReversalService = require('../../src/services/paymentReversalService');
const { FinanceError } = require('../../src/services/financeFoundationService');

describe('paymentReversalService', () => {
  let executed;

  beforeEach(() => {
    executed = [];
    mockClientReleased = false;
    mockQuery = async (sql, params) => {
      executed.push({ target: 'pool', sql, params });
      return { rows: [] };
    };
    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });
      return { rows: [] };
    };
  });

  function setupRequestMock({
    projectStatus = 'ACTIVE',
    payment = { payment_id: 50, project_id: 11, payment_number: 'SBL-PAY-0050', payment_type: 'ADVANCE', amount: '10000.00', payment_method: 'CASH' },
    existingReversal = null,
    insertError = null,
  } = {}) {
    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });

      if (sql.includes('FROM public.projects') && sql.includes('FOR UPDATE')) {
        return projectStatus ? { rows: [{ project_id: 11, project_status: projectStatus }] } : { rows: [] };
      }
      if (sql.includes('FROM public.payments') && sql.includes('FOR UPDATE')) {
        return { rows: payment ? [payment] : [] };
      }
      if (sql.includes('FROM public.payment_reversals') && sql.includes("('PENDING', 'APPROVED')")) {
        return { rows: existingReversal ? [existingReversal] : [] };
      }
      if (sql.includes('INSERT INTO public.payment_reversals')) {
        if (insertError) {
          throw insertError;
        }
        return {
          rows: [
            {
              reversal_id: 201,
              payment_id: params[0],
              project_id: params[1],
              reversal_status: 'PENDING',
              reason: params[2],
              requested_by: params[3],
              requested_at: '2026-12-16T10:30:00Z',
              reviewed_by: null,
              reviewed_at: null,
              review_notes: null,
              created_at: '2026-12-16T10:30:00Z',
            },
          ],
        };
      }
      return { rows: [] };
    };
  }

  function setupReviewMock({
    projectStatus = 'ACTIVE',
    payment = { payment_id: '50', project_id: '11' },
    reversal = {
      reversal_id: '201',
      payment_id: '50',
      project_id: '11',
      reversal_status: 'PENDING',
      reason: 'Duplicate payment',
      requested_by: '3',
      requested_at: '2026-12-16T10:30:00Z',
      reviewed_by: null,
      reviewed_at: null,
      review_notes: null,
      created_at: '2026-12-16T10:30:00Z',
    },
    updateError = null,
  } = {}) {
    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });

      if (sql.includes('FROM public.payment_reversals') && !sql.includes('FOR UPDATE')) {
        return {
          rows: reversal
            ? [{ reversal_id: reversal.reversal_id, project_id: reversal.project_id, payment_id: reversal.payment_id }]
            : [],
        };
      }
      if (sql.includes('FROM public.projects') && sql.includes('FOR UPDATE')) {
        return projectStatus ? { rows: [{ project_id: reversal ? reversal.project_id : '11', project_status: projectStatus }] } : { rows: [] };
      }
      if (sql.includes('FROM public.payments') && sql.includes('FOR UPDATE')) {
        return { rows: payment ? [payment] : [] };
      }
      if (sql.includes('FROM public.payment_reversals') && sql.includes('FOR UPDATE')) {
        return { rows: reversal ? [reversal] : [] };
      }
      if (sql.includes('UPDATE public.payment_reversals')) {
        if (updateError) {
          throw updateError;
        }
        return {
          rows: [
            {
              ...reversal,
              reversal_status: params[0],
              reviewed_by: params[1],
              reviewed_at: '2026-12-16T11:00:00Z',
              review_notes: params[2],
            },
          ],
        };
      }
      return { rows: [] };
    };
  }

  it('allows OWNER and ACCOUNTS to request a PENDING payment reversal with project-first locking and no manual audit/payment mutation', async () => {
    for (const [userId, userRole] of [[1, 'OWNER'], [3, 'ACCOUNTS']]) {
      executed = [];
      setupRequestMock();

      const res = await paymentReversalService.requestPaymentReversal({
        userId,
        userRole,
        projectId: 11,
        paymentId: 50,
        reason: '  Entered wrong amount  ',
      });

      assert.strictEqual(res.reversalId, '201');
      assert.strictEqual(res.paymentId, '50');
      assert.strictEqual(res.projectId, '11');
      assert.strictEqual(res.reversalStatus, 'PENDING');
      assert.strictEqual(res.requestedBy, String(userId));
      assert.strictEqual(res.reason, 'Entered wrong amount');

      const lockOrder = executed
        .filter((q) => q.sql.includes('FOR UPDATE'))
        .map((q) => (q.sql.includes('FROM public.projects') ? 'projects' : 'payments'));
      assert.deepStrictEqual(lockOrder, ['projects', 'payments']);

      const insertCall = executed.find((q) => q.sql.includes('INSERT INTO public.payment_reversals'));
      assert.ok(insertCall);
      const insertCols = insertCall.sql.split('VALUES')[0];
      assert.ok(!insertCols.includes('reversal_id'));
      assert.ok(!insertCols.includes('reviewed_by'));

      assert.ok(!executed.some((q) => q.sql.includes('finance_audit_history')));
      assert.ok(!executed.some((q) => q.sql.includes('UPDATE public.payments')));
      assert.ok(!executed.some((q) => q.sql.includes('DELETE FROM public.payments')));
      assert.ok(executed.some((q) => q.sql === 'COMMIT'));
      assert.strictEqual(mockClientReleased, true);
    }
  });

  it('denies PROJECT_MANAGER from requesting a payment reversal', async () => {
    await assert.rejects(
      () =>
        paymentReversalService.requestPaymentReversal({
          userId: 2,
          userRole: 'PROJECT_MANAGER',
          projectId: 11,
          paymentId: 50,
          reason: 'Test',
        }),
      (err) => err instanceof FinanceError && err.statusCode === 403
    );
  });

  it('allows OWNER to approve and reject a PENDING reversal with project -> payment -> reversal locking, without setting reviewed_at or manual audit', async () => {
    for (const decision of ['approved', 'REJECTED']) {
      executed = [];
      setupReviewMock();

      const res = await paymentReversalService.reviewPaymentReversal({
        userId: 1,
        userRole: 'OWNER',
        paymentId: 50,
        reversalId: 201,
        decision,
        reviewNotes: '  Verified bank statement  ',
      });

      assert.strictEqual(res.reversalId, '201');
      assert.strictEqual(res.paymentId, '50');
      assert.strictEqual(res.projectId, '11');
      assert.strictEqual(res.reversalStatus, decision.toUpperCase());
      assert.strictEqual(res.requestedBy, '3');
      assert.strictEqual(res.reviewedBy, '1');
      assert.strictEqual(res.reviewNotes, 'Verified bank statement');

      const lockOrder = executed
        .filter((q) => q.sql.includes('FOR UPDATE'))
        .map((q) => {
          if (q.sql.includes('FROM public.projects')) return 'projects';
          if (q.sql.includes('FROM public.payments')) return 'payments';
          return 'payment_reversals';
        });
      assert.deepStrictEqual(lockOrder, ['projects', 'payments', 'payment_reversals']);

      const updateCall = executed.find((q) => q.sql.includes('UPDATE public.payment_reversals'));
      assert.ok(updateCall);
      assert.ok(!updateCall.sql.includes('reviewed_at ='));
      assert.ok(!updateCall.sql.includes('reason ='));
      assert.ok(!updateCall.sql.includes('requested_by ='));

      assert.ok(!executed.some((q) => q.sql.includes('finance_audit_history')));
      assert.ok(!executed.some((q) => q.sql.includes('UPDATE public.invoices')));
      assert.ok(executed.some((q) => q.sql === 'COMMIT'));
      assert.strictEqual(mockClientReleased, true);
    }
  });

  it('denies ACCOUNTS and PROJECT_MANAGER from reviewing a payment reversal', async () => {
    for (const role of ['ACCOUNTS', 'PROJECT_MANAGER']) {
      await assert.rejects(
        () =>
          paymentReversalService.reviewPaymentReversal({
            userId: 3,
            userRole: role,
            paymentId: 50,
            reversalId: 201,
            decision: 'APPROVED',
            reviewNotes: 'Attempt',
          }),
        (err) => err instanceof FinanceError && err.statusCode === 403
      );
    }
  });

  it('rejects invalid IDs, invalid reasons, invalid review decisions, and invalid review notes', async () => {
    await assert.rejects(
      () =>
        paymentReversalService.requestPaymentReversal({
          userId: 1,
          userRole: 'OWNER',
          projectId: 0,
          paymentId: -2,
          reason: '   ',
        }),
      (err) =>
        err instanceof FinanceError &&
        err.statusCode === 400 &&
        Boolean(err.fieldErrors.projectId) &&
        Boolean(err.fieldErrors.paymentId) &&
        Boolean(err.fieldErrors.reason)
    );

    await assert.rejects(
      () =>
        paymentReversalService.reviewPaymentReversal({
          userId: 1,
          userRole: 'OWNER',
          paymentId: 0,
          reversalId: 'bad',
          decision: 'PENDING',
          reviewNotes: 'N'.repeat(2001),
        }),
      (err) =>
        err instanceof FinanceError &&
        err.statusCode === 400 &&
        Boolean(err.fieldErrors.paymentId) &&
        Boolean(err.fieldErrors.reversalId) &&
        Boolean(err.fieldErrors.decision) &&
        Boolean(err.fieldErrors.reviewNotes)
    );
  });

  it('rejects missing project, inactive project, missing payment, payment/project mismatch, and missing/already-reviewed reversal', async () => {
    // Missing project
    setupRequestMock({ projectStatus: null });
    await assert.rejects(
      () => paymentReversalService.requestPaymentReversal({ userId: 1, userRole: 'OWNER', projectId: 11, paymentId: 50, reason: 'Err' }),
      (err) => err instanceof FinanceError && err.statusCode === 404
    );

    // Inactive project on request
    setupRequestMock({ projectStatus: 'COMPLETED' });
    await assert.rejects(
      () => paymentReversalService.requestPaymentReversal({ userId: 1, userRole: 'OWNER', projectId: 11, paymentId: 50, reason: 'Err' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );

    // Missing payment
    setupRequestMock({ payment: null });
    await assert.rejects(
      () => paymentReversalService.requestPaymentReversal({ userId: 1, userRole: 'OWNER', projectId: 11, paymentId: 50, reason: 'Err' }),
      (err) => err instanceof FinanceError && err.statusCode === 404
    );

    // Payment/project mismatch
    setupRequestMock({ payment: { payment_id: 50, project_id: 99 } });
    await assert.rejects(
      () => paymentReversalService.requestPaymentReversal({ userId: 1, userRole: 'OWNER', projectId: 11, paymentId: 50, reason: 'Err' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );

    // Missing reversal on review
    setupReviewMock({ reversal: null });
    await assert.rejects(
      () => paymentReversalService.reviewPaymentReversal({ userId: 1, userRole: 'OWNER', paymentId: 50, reversalId: 999, decision: 'APPROVED' }),
      (err) => err instanceof FinanceError && err.statusCode === 404
    );

    // Inactive project on review
    setupReviewMock({ projectStatus: 'CANCELLED' });
    await assert.rejects(
      () => paymentReversalService.reviewPaymentReversal({ userId: 1, userRole: 'OWNER', paymentId: 50, reversalId: 201, decision: 'APPROVED' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );

    // Already reviewed reversal
    setupReviewMock({
      reversal: {
        reversal_id: 201,
        payment_id: 50,
        project_id: 11,
        reversal_status: 'APPROVED',
        reason: 'Dup',
        requested_by: 3,
      },
    });
    await assert.rejects(
      () => paymentReversalService.reviewPaymentReversal({ userId: 1, userRole: 'OWNER', paymentId: 50, reversalId: 201, decision: 'REJECTED' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
  });

  it('rejects duplicate PENDING or APPROVED reversal and maps DB 23505 unique constraint conflict to HTTP 409 with rollback', async () => {
    for (const status of ['PENDING', 'APPROVED']) {
      setupRequestMock({ existingReversal: { reversal_id: 200, reversal_status: status } });
      await assert.rejects(
        () => paymentReversalService.requestPaymentReversal({ userId: 1, userRole: 'OWNER', projectId: 11, paymentId: 50, reason: 'Dup' }),
        (err) => err instanceof FinanceError && err.statusCode === 409
      );
      assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
      assert.strictEqual(mockClientReleased, true);
      executed = [];
    }

    // Concurrent DB unique index violation (23505)
    setupRequestMock({
      insertError: Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' }),
    });
    await assert.rejects(
      () => paymentReversalService.requestPaymentReversal({ userId: 1, userRole: 'OWNER', projectId: 11, paymentId: 50, reason: 'Dup' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
    assert.strictEqual(mockClientReleased, true);
  });

  it('rolls back transaction on trigger/database error during review', async () => {
    setupReviewMock({
      updateError: Object.assign(new Error('Only an active OWNER may approve or reject payment reversals'), { code: '42501' }),
    });

    await assert.rejects(
      () => paymentReversalService.reviewPaymentReversal({ userId: 1, userRole: 'OWNER', paymentId: 50, reversalId: 201, decision: 'APPROVED' }),
      (err) => err instanceof FinanceError && err.statusCode === 403
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
    assert.strictEqual(mockClientReleased, true);
  });

  it('preserves valid BIGINT string IDs above Number.MAX_SAFE_INTEGER and rejects values above PostgreSQL BIGINT max', async () => {
    const bigProjectId = '9007199254740993';
    const bigPaymentId = '9007199254740999';
    const bigReversalId = '9223372036854775807';
    const aboveMax = '9223372036854775808';

    setupReviewMock({
      payment: { payment_id: bigPaymentId, project_id: bigProjectId },
      reversal: {
        reversal_id: bigReversalId,
        payment_id: bigPaymentId,
        project_id: bigProjectId,
        reversal_status: 'PENDING',
        reason: 'Large ID reversal',
        requested_by: '3',
        requested_at: '2026-12-16T10:30:00Z',
        reviewed_by: null,
        reviewed_at: null,
        review_notes: null,
        created_at: '2026-12-16T10:30:00Z',
      },
    });

    const res = await paymentReversalService.reviewPaymentReversal({
      userId: 1,
      userRole: 'OWNER',
      paymentId: bigPaymentId,
      reversalId: bigReversalId,
      decision: 'APPROVED',
      reviewNotes: 'Exact BIGINT',
    });

    assert.strictEqual(res.reversalId, bigReversalId);
    assert.strictEqual(res.paymentId, bigPaymentId);
    assert.strictEqual(res.projectId, bigProjectId);
    assert.strictEqual(res.requestedBy, '3');
    assert.strictEqual(res.reviewedBy, '1');

    // Values above PostgreSQL BIGINT maximum must be rejected with 400
    await assert.rejects(
      () => paymentReversalService.requestPaymentReversal({
        userId: 1,
        userRole: 'OWNER',
        projectId: aboveMax,
        paymentId: bigPaymentId,
        reason: 'Too large',
      }),
      (err) => err instanceof FinanceError && err.statusCode === 400 && Boolean(err.fieldErrors.projectId)
    );
    await assert.rejects(
      () => paymentReversalService.reviewPaymentReversal({
        userId: 1,
        userRole: 'OWNER',
        paymentId: bigPaymentId,
        reversalId: aboveMax,
        decision: 'APPROVED',
      }),
      (err) => err instanceof FinanceError && err.statusCode === 400 && Boolean(err.fieldErrors.reversalId)
    );
  });

  it('rejects payment/reversal mismatch and project/payment mismatch inside reviewPaymentReversal transaction with 409', async () => {
    // 1. Locked reversal's payment_id does not match supplied paymentId
    setupReviewMock({
      payment: { payment_id: '50', project_id: '11' },
      reversal: {
        reversal_id: '201',
        payment_id: '50',
        project_id: '11',
        reversal_status: 'PENDING',
        reason: 'Mismatch test',
        requested_by: '3',
      },
    });
    await assert.rejects(
      () => paymentReversalService.reviewPaymentReversal({
        userId: 1,
        userRole: 'OWNER',
        paymentId: '99',
        reversalId: '201',
        decision: 'APPROVED',
      }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /does not belong/i.test(err.message)
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
    assert.strictEqual(mockClientReleased, true);

    // 2. Locked reversal's project_id does not match locked payment's project_id
    executed = [];
    setupReviewMock({
      payment: { payment_id: '50', project_id: '99' },
      reversal: {
        reversal_id: '201',
        payment_id: '50',
        project_id: '11',
        reversal_status: 'PENDING',
        reason: 'Project mismatch',
        requested_by: '3',
      },
    });
    await assert.rejects(
      () => paymentReversalService.reviewPaymentReversal({
        userId: 1,
        userRole: 'OWNER',
        paymentId: '50',
        reversalId: '201',
        decision: 'APPROVED',
      }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /project/i.test(err.message)
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
    assert.strictEqual(mockClientReleased, true);
  });
});
