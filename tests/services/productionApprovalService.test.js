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

const productionApprovalService = require('../../src/services/productionApprovalService');
const { FinanceError } = require('../../src/services/financeFoundationService');

describe('productionApprovalService', () => {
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

  function setupMock({
    projectStatus = 'ACTIVE',
    acceptedQuotation = { quotation_id: 20, project_id: 11, quotation_status: 'ACCEPTED', total_amount: '100000.00' },
    effectiveAdvanceTotal = '10000.00',
    existingApproval = null,
    insertError = null,
  } = {}) {
    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });

      if (sql.includes('FROM public.projects') && sql.includes('FOR UPDATE')) {
        return projectStatus ? { rows: [{ project_id: 11, project_status: projectStatus }] } : { rows: [] };
      }
      if (sql.includes('FROM public.quotations') && sql.includes('ACCEPTED')) {
        return { rows: acceptedQuotation ? [acceptedQuotation] : [] };
      }
      if (sql.includes('get_project_effective_advance_total')) {
        return { rows: [{ effective_advance_total: effectiveAdvanceTotal }] };
      }
      if (sql.includes('FROM public.project_production_approvals')) {
        return { rows: existingApproval ? [existingApproval] : [] };
      }
      if (sql.includes('INSERT INTO public.project_production_approvals')) {
        if (insertError) {
          throw insertError;
        }
        return {
          rows: [
            {
              approval_id: 401,
              project_id: params[0],
              quotation_id: params[1],
              required_advance_amount: params[2],
              effective_advance_at_approval: params[3],
              reason: params[4],
              approved_by: params[5],
              approved_at: '2026-12-17T07:45:00Z',
              created_at: '2026-12-17T07:45:00Z',
            },
          ],
        };
      }
      return { rows: [] };
    };
  }

  it('allows OWNER to create a valid special approval below 30% using tax-inclusive total, project-first lock order, and no manual audit or stage change', async () => {
    // 100.05 * 0.30 = 30.015 -> rounds half-up to 30.02
    setupMock({
      acceptedQuotation: { quotation_id: 20, project_id: 11, quotation_status: 'ACCEPTED', total_amount: '100.05' },
      effectiveAdvanceTotal: '30.01',
    });

    const res = await productionApprovalService.createProductionApproval({
      userId: 1,
      userRole: 'OWNER',
      projectId: 11,
      reason: '  VIP repeat client urgent fabrication  ',
    });

    assert.strictEqual(res.approvalId, 401);
    assert.strictEqual(res.projectId, 11);
    assert.strictEqual(res.quotationId, 20);
    assert.strictEqual(res.requiredAdvanceAmount, '30.02');
    assert.strictEqual(res.effectiveAdvanceAtApproval, '30.01');
    assert.strictEqual(res.reason, 'VIP repeat client urgent fabrication');
    assert.strictEqual(res.approvedBy, 1);

    const lockOrder = executed
      .filter((q) => q.sql.includes('FOR UPDATE'))
      .map((q) => (q.sql.includes('FROM public.projects') ? 'projects' : 'quotations'));
    assert.deepStrictEqual(lockOrder, ['projects', 'quotations']);

    const insertCall = executed.find((q) => q.sql.includes('INSERT INTO public.project_production_approvals'));
    assert.ok(insertCall);
    const insertCols = insertCall.sql.split('VALUES')[0];
    assert.ok(!insertCols.includes('approval_id'));
    assert.ok(!insertCols.includes('approved_at'));

    assert.ok(!executed.some((q) => q.sql.includes('change_project_stage')));
    assert.ok(!executed.some((q) => q.sql.includes('finance_audit_history')));
    assert.ok(!executed.some((q) => q.sql.includes('UPDATE public.payments')));
    assert.ok(!executed.some((q) => q.sql.includes('UPDATE public.invoices')));
    assert.ok(!executed.some((q) => q.sql.includes('UPDATE public.quotations')));
    assert.ok(!executed.some((q) => q.sql.includes('UPDATE public.projects')));
    assert.ok(executed.some((q) => q.sql === 'COMMIT'));
    assert.strictEqual(mockClientReleased, true);
  });

  it('denies ACCOUNTS, PROJECT_MANAGER, and missing/invalid authenticated users', async () => {
    for (const role of ['ACCOUNTS', 'PROJECT_MANAGER']) {
      await assert.rejects(
        () =>
          productionApprovalService.createProductionApproval({
            userId: 3,
            userRole: role,
            projectId: 11,
            reason: 'Override',
          }),
        (err) => err instanceof FinanceError && err.statusCode === 403
      );
    }

    await assert.rejects(
      () =>
        productionApprovalService.createProductionApproval({
          userId: 0,
          userRole: 'OWNER',
          projectId: 11,
          reason: 'Override',
        }),
      (err) => err instanceof FinanceError && err.statusCode === 401
    );
  });

  it('rejects invalid projectId and missing/blank/overlong reason', async () => {
    await assert.rejects(
      () =>
        productionApprovalService.createProductionApproval({
          userId: 1,
          userRole: 'OWNER',
          projectId: -1,
          reason: '   ',
        }),
      (err) =>
        err instanceof FinanceError &&
        err.statusCode === 400 &&
        Boolean(err.fieldErrors.projectId) &&
        Boolean(err.fieldErrors.reason)
    );

    await assert.rejects(
      () =>
        productionApprovalService.createProductionApproval({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          reason: 'R'.repeat(2001),
        }),
      (err) => err instanceof FinanceError && err.statusCode === 400 && Boolean(err.fieldErrors.reason)
    );
  });

  it('rejects missing project, inactive project, missing ACCEPTED quotation, and invalid quotation/effective advance totals', async () => {
    setupMock({ projectStatus: null });
    await assert.rejects(
      () => productionApprovalService.createProductionApproval({ userId: 1, userRole: 'OWNER', projectId: 11, reason: 'Urgent' }),
      (err) => err instanceof FinanceError && err.statusCode === 404
    );

    setupMock({ projectStatus: 'COMPLETED' });
    await assert.rejects(
      () => productionApprovalService.createProductionApproval({ userId: 1, userRole: 'OWNER', projectId: 11, reason: 'Urgent' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );

    setupMock({ acceptedQuotation: null });
    await assert.rejects(
      () => productionApprovalService.createProductionApproval({ userId: 1, userRole: 'OWNER', projectId: 11, reason: 'Urgent' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );

    setupMock({
      acceptedQuotation: { quotation_id: 20, project_id: 11, quotation_status: 'ACCEPTED', total_amount: '-10.00' },
    });
    await assert.rejects(
      () => productionApprovalService.createProductionApproval({ userId: 1, userRole: 'OWNER', projectId: 11, reason: 'Urgent' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );

    setupMock({ effectiveAdvanceTotal: null });
    await assert.rejects(
      () => productionApprovalService.createProductionApproval({ userId: 1, userRole: 'OWNER', projectId: 11, reason: 'Urgent' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
  });

  it('rejects unnecessary approval when effective advance is exactly 30% or greater than 30%', async () => {
    for (const effectiveAdvanceTotal of ['30000.00', '35000.00']) {
      executed = [];
      setupMock({
        acceptedQuotation: { quotation_id: 20, project_id: 11, quotation_status: 'ACCEPTED', total_amount: '100000.00' },
        effectiveAdvanceTotal,
      });

      await assert.rejects(
        () => productionApprovalService.createProductionApproval({ userId: 1, userRole: 'OWNER', projectId: 11, reason: 'Urgent' }),
        (err) => err instanceof FinanceError && err.statusCode === 409 && /30%/.test(err.message)
      );
      assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.project_production_approvals')));
    }
  });

  it('reflects approved reversals through get_project_effective_advance_total and rejects duplicate approval with HTTP 409', async () => {
    // Approved reversal reduced effective advance from 30000.00 to 20000.00 -> below 30% -> permitted
    setupMock({
      acceptedQuotation: { quotation_id: 20, project_id: 11, quotation_status: 'ACCEPTED', total_amount: '100000.00' },
      effectiveAdvanceTotal: '20000.00',
    });
    const ok = await productionApprovalService.createProductionApproval({
      userId: 1,
      userRole: 'OWNER',
      projectId: 11,
      reason: 'Advance reversed by customer',
    });
    assert.strictEqual(ok.effectiveAdvanceAtApproval, '20000.00');
    assert.ok(executed.some((q) => q.sql.includes('get_project_effective_advance_total')));

    // Duplicate existing row -> 409
    executed = [];
    setupMock({ existingApproval: { approval_id: 400 } });
    await assert.rejects(
      () => productionApprovalService.createProductionApproval({ userId: 1, userRole: 'OWNER', projectId: 11, reason: 'Dup' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );

    // Concurrent DB unique constraint (23505) -> 409 + rollback
    executed = [];
    setupMock({
      insertError: Object.assign(new Error('duplicate key'), { code: '23505' }),
    });
    await assert.rejects(
      () => productionApprovalService.createProductionApproval({ userId: 1, userRole: 'OWNER', projectId: 11, reason: 'Dup' }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
    assert.strictEqual(mockClientReleased, true);
  });

  it('preserves BIGINT IDs greater than Number.MAX_SAFE_INTEGER in query parameters and mapped results without rounding', async () => {
    const bigQuotationId = '9007199254740993';
    const bigApprovalId = '9007199254740995';
    const bigProjectId = '9007199254740997';
    const bigApprovedBy = '9007199254740999';

    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });

      if (sql.includes('FROM public.projects') && sql.includes('FOR UPDATE')) {
        return { rows: [{ project_id: 11, project_status: 'ACTIVE' }] };
      }
      if (sql.includes('FROM public.quotations') && sql.includes('ACCEPTED')) {
        return {
          rows: [
            {
              quotation_id: bigQuotationId,
              project_id: 11,
              quotation_status: 'ACCEPTED',
              total_amount: '100000.00',
            },
          ],
        };
      }
      if (sql.includes('get_project_effective_advance_total')) {
        return { rows: [{ effective_advance_total: '10000.00' }] };
      }
      if (sql.includes('FROM public.project_production_approvals')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO public.project_production_approvals')) {
        return {
          rows: [
            {
              approval_id: bigApprovalId,
              project_id: bigProjectId,
              quotation_id: params[1],
              required_advance_amount: params[2],
              effective_advance_at_approval: params[3],
              reason: params[4],
              approved_by: bigApprovedBy,
              approved_at: '2026-12-17T08:15:00Z',
              created_at: '2026-12-17T08:15:00Z',
            },
          ],
        };
      }
      return { rows: [] };
    };

    const res = await productionApprovalService.createProductionApproval({
      userId: 1,
      userRole: 'OWNER',
      projectId: 11,
      reason: 'BIGINT precision check',
    });

    const dupCheck = executed.find((q) => q.sql.includes('FROM public.project_production_approvals'));
    assert.strictEqual(dupCheck.params[1], bigQuotationId);

    const insertCall = executed.find((q) => q.sql.includes('INSERT INTO public.project_production_approvals'));
    assert.strictEqual(insertCall.params[1], bigQuotationId);

    assert.strictEqual(res.approvalId, bigApprovalId);
    assert.strictEqual(res.projectId, bigProjectId);
    assert.strictEqual(res.quotationId, bigQuotationId);
    assert.strictEqual(res.approvedBy, bigApprovedBy);

    // Safe integer IDs continue to return as numbers
    const safeMapped = productionApprovalService.mapProductionApprovalRow({
      approval_id: '401',
      project_id: '11',
      quotation_id: '20',
      required_advance_amount: '30000.00',
      effective_advance_at_approval: '10000.00',
      reason: 'Normal IDs',
      approved_by: '1',
    });
    assert.strictEqual(safeMapped.approvalId, 401);
    assert.strictEqual(safeMapped.projectId, 11);
    assert.strictEqual(safeMapped.quotationId, 20);
    assert.strictEqual(safeMapped.approvedBy, 1);
  });

  it('normalizeBigIntId handles safe numbers, large decimal strings, and BigInt values while rejecting unsafe or invalid inputs', () => {
    const { normalizeBigIntId } = productionApprovalService;

    // Safe numbers
    assert.strictEqual(normalizeBigIntId(1), 1);
    assert.strictEqual(normalizeBigIntId(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);

    // Large and safe decimal strings
    assert.strictEqual(normalizeBigIntId('401'), 401);
    assert.strictEqual(normalizeBigIntId('9007199254740993'), '9007199254740993');

    // Large and safe BigInt values
    assert.strictEqual(normalizeBigIntId(42n), 42);
    assert.strictEqual(normalizeBigIntId(9007199254740993n), '9007199254740993');

    // Unsafe or invalid inputs throw FinanceError
    for (const bad of [
      Number.MAX_SAFE_INTEGER + 1,
      0,
      -5,
      1.5,
      NaN,
      Infinity,
      0n,
      -1n,
      '0',
      '-10',
      'abc',
      null,
      undefined,
    ]) {
      assert.throws(
        () => normalizeBigIntId(bad),
        (err) => err instanceof FinanceError && err.statusCode === 400
      );
    }
  });
});
