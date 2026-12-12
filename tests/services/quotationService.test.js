'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const dbPath = path.resolve(__dirname, '../../src/config/database.js');
let mockQuery = async () => ({ rows: [] });
let mockClientQuery = async () => ({ rows: [] });

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQuery(...args),
    connect: async () => ({
      query: async (...args) => mockClientQuery(...args),
      release: () => {},
    }),
  },
};

const quotationService = require('../../src/services/quotationService');

describe('quotationService', () => {
  let executed;

  beforeEach(() => {
    executed = [];
    mockQuery = async (sql, params) => {
      executed.push({ target: 'pool', sql, params });
      return { rows: [] };
    };
    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });
      return { rows: [] };
    };
  });

  it('blocks PROJECT_MANAGER from all quotation operations with 403', async () => {
    await assert.rejects(
      () => quotationService.listQuotations({ userId: 2, role: 'PROJECT_MANAGER' }),
      (e) => e.statusCode === 403
    );
    await assert.rejects(
      () => quotationService.createDraftQuotation({ userId: 2, role: 'PROJECT_MANAGER', projectId: 1, budgetId: 1 }),
      (e) => e.statusCode === 403
    );
    await assert.rejects(
      () => quotationService.acceptQuotation({ userId: 2, role: 'PROJECT_MANAGER', quotationId: 1 }),
      (e) => e.statusCode === 403
    );
  });

  it('blocks ACCOUNTS from OWNER-only approveQuotation and requestQuotationRevision with 403', async () => {
    await assert.rejects(
      () => quotationService.approveQuotation({ userId: 3, role: 'ACCOUNTS', quotationId: 1 }),
      (e) => e.statusCode === 403
    );
    await assert.rejects(
      () => quotationService.requestQuotationRevision({ userId: 3, role: 'ACCOUNTS', quotationId: 1, revisionReason: 'Test' }),
      (e) => e.statusCode === 403
    );
  });

  it('rejects createDraftQuotation when budget is not APPROVED', async () => {
    mockClientQuery = async (sql) => {
      if (sql.includes('FROM public.projects p')) return { rows: [{ project_id: 2, project_status: 'ACTIVE', stage_order: 4 }] };
      if (sql.includes('FROM public.budgets')) return { rows: [{ budget_id: 5, project_id: 2, approval_status: 'PENDING' }] };
      return { rows: [] };
    };

    await assert.rejects(
      () => quotationService.createDraftQuotation({ userId: 3, role: 'ACCOUNTS', projectId: 2, budgetId: 5 }),
      (e) => e.statusCode === 409 && e.message.includes('OWNER-approved')
    );
  });

  it('creates empty DRAFT quotation with QUOTATION document number and historical settings fallback', async () => {
    mockClientQuery = async (sql, params) => {
      executed.push({ sql, params });
      if (sql.includes('FROM public.projects p')) return { rows: [{ project_id: 2, project_status: 'ACTIVE', stage_order: 4 }] };
      if (sql.includes('FROM public.budgets')) return { rows: [{ budget_id: 1, project_id: 2, approval_status: 'APPROVED' }] };
      if (sql.includes('FROM public.quotations') && sql.includes('LIMIT 1')) return { rows: [] };
      if (sql.includes('MAX(version_number)')) return { rows: [{ next_version: 2 }] };
      if (sql.includes('next_finance_document_number')) {
        assert.strictEqual(params[0], 'QUOTATION');
        return { rows: [{ document_number: 'SBL-QUO-0001' }] };
      }
      if (sql.includes('INSERT INTO public.quotations')) return { rows: [{ quotation_id: 10 }] };
      if (sql.includes('INSERT INTO public.finance_audit_history')) return { rows: [{ audit_id: 50 }] };
      return { rows: [] };
    };

    const res = await quotationService.createDraftQuotation({
      userId: 3,
      role: 'ACCOUNTS',
      projectId: 2,
      budgetId: 1,
      quotationDate: '2026-04-01',
    });

    assert.strictEqual(res.quotationId, 10);
    assert.strictEqual(res.quotationNumber, 'SBL-QUO-0001');
    assert.strictEqual(res.versionNumber, 2);
    assert.ok(executed.some((q) => q.sql.includes('INSERT INTO public.quotation_history')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.quotation_items')));
  });

  it('importBudgetItemsToQuotation sets unit_price to 0.00 and records history + audit atomically', async () => {
    mockClientQuery = async (sql, params) => {
      executed.push({ sql, params });
      if (sql.includes('FROM public.quotations') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            quotation_id: 10, project_id: 2, budget_id: 1, version_number: 2,
            quotation_status: 'DRAFT', quotation_date: '2026-05-10', tax_enabled: true, tax_rate: '18.0000',
          }],
        };
      }
      if (sql.includes('FROM public.budget_items')) {
        return { rows: [{ item_name: 'Steel Frame', description: 'Heavy', quantity: '2.00' }] };
      }
      if (sql.includes('SELECT total_price FROM public.quotation_items')) {
        return { rows: [{ total_price: '0.00' }] };
      }
      if (sql.includes('INSERT INTO public.finance_audit_history')) return { rows: [{ audit_id: 51 }] };
      return { rows: [] };
    };

    const res = await quotationService.importBudgetItemsToQuotation({ userId: 3, role: 'ACCOUNTS', quotationId: 10 });
    assert.strictEqual(res.importedCount, 1);
    assert.strictEqual(res.totalAmount, 0);
    const insertItemCall = executed.find((q) => q.sql.includes('INSERT INTO public.quotation_items'));
    assert.ok(insertItemCall.sql.includes('0.00, 0.00'));
    assert.ok(executed.some((q) => q.sql.includes('BUDGET_ITEMS_IMPORTED') || q.params?.includes('BUDGET_ITEMS_IMPORTED')));
  });

  it('acceptQuotation advances Stage 4 to Stage 5 via change_project_stage in the same transaction', async () => {
    mockClientQuery = async (sql, params) => {
      executed.push({ sql, params });
      if (sql.includes('FROM public.quotations') && sql.includes('FOR UPDATE')) {
        return { rows: [{ quotation_id: 10, project_id: 2, version_number: 2, quotation_status: 'SENT' }] };
      }
      if (sql.includes('FROM public.projects p')) {
        return { rows: [{ project_id: 2, project_status: 'ACTIVE', stage_order: 4 }] };
      }
      if (sql.includes('FROM public.project_stages')) {
        return { rows: [{ stage_id: 5 }] };
      }
      if (sql.includes('INSERT INTO public.finance_audit_history')) return { rows: [{ audit_id: 52 }] };
      return { rows: [] };
    };

    const res = await quotationService.acceptQuotation({ userId: 3, role: 'ACCOUNTS', quotationId: 10 });
    assert.strictEqual(res.quotationStatus, 'ACCEPTED');
    assert.strictEqual(res.stageAdvanced, true);
    const stageCall = executed.find((q) => q.sql.includes('change_project_stage'));
    assert.ok(stageCall);
    assert.strictEqual(stageCall.params[2], 5);
  });
});
