'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
let mockQueryFn = async () => ({ rows: [] });

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQueryFn(...args),
  },
};

const budgetService = require('../../src/services/budgetService');

describe('budgetService', () => {
  beforeEach(() => {
    mockQueryFn = async () => ({ rows: [] });
  });

  describe('listBudgets', () => {
    it('rejects missing or non-positive userId', async () => {
      await assert.rejects(
        () => budgetService.listBudgets({ userId: null, role: 'OWNER' }),
        /userId/
      );
      await assert.rejects(
        () => budgetService.listBudgets({ userId: 0, role: 'ACCOUNTS' }),
        /userId/
      );
    });

    it('rejects PROJECT_MANAGER and unknown roles', async () => {
      await assert.rejects(
        () => budgetService.listBudgets({ userId: 1, role: 'PROJECT_MANAGER' }),
        /Unauthorized/
      );
      await assert.rejects(
        () => budgetService.listBudgets({ userId: 1, role: 'UNKNOWN' }),
        /Unauthorized/
      );
    });

    it('maps budget rows, itemCount, totalCost, and pagination for OWNER/ACCOUNTS', async () => {
      mockQueryFn = async (sql) => {
        if (sql.includes('COUNT(*)::int AS total')) {
          return { rows: [{ total: 1 }] };
        }
        return {
          rows: [
            {
              budget_id: '10',
              project_id: '5',
              design_id: '3',
              version_number: '2',
              approval_status: 'PENDING',
              created_at: new Date('2026-11-20T08:00:00Z'),
              approved_at: null,
              project_code: 'SBL-2026-0005',
              project_name: 'Colombo Mall Sign',
              project_status: 'ACTIVE',
              customer_name: 'Dialog Axiata PLC',
              stage_order: '4',
              stage_name: 'BUDGET_AND_QUOTATION',
              prepared_by_name: 'Nimali Accounts',
              approved_by_name: null,
              item_count: '3',
              total_cost: '145000.50',
            },
          ],
        };
      };

      const res = await budgetService.listBudgets({ userId: '2', role: 'ACCOUNTS' });
      assert.strictEqual(res.budgets.length, 1);
      assert.strictEqual(res.budgets[0].budgetId, 10);
      assert.strictEqual(res.budgets[0].versionNumber, 2);
      assert.strictEqual(res.budgets[0].approvalStatus, 'PENDING');
      assert.strictEqual(res.budgets[0].itemCount, 3);
      assert.strictEqual(res.budgets[0].totalCost, 145000.5);
      assert.strictEqual(res.pagination.totalCount, 1);
      assert.strictEqual(res.pagination.totalPages, 1);
    });

    it('applies approval_status filter and escaped ILIKE search filter', async () => {
      const capturedParams = [];
      let capturedSql = '';
      mockQueryFn = async (sql, params) => {
        if (sql.includes('COUNT(*)::int AS total')) {
          capturedSql = sql;
          capturedParams.push(params);
          return { rows: [{ total: 0 }] };
        }
        return { rows: [] };
      };

      await budgetService.listBudgets({
        userId: 1,
        role: 'OWNER',
        search: 'SBL%2026',
        status: 'APPROVED',
      });

      assert.match(capturedSql, /b\.approval_status = \$2/);
      assert.match(capturedSql, /ILIKE \$1 ESCAPE/);
      assert.strictEqual(capturedParams[0][0], '%SBL\\%2026%');
      assert.strictEqual(capturedParams[0][1], 'APPROVED');
    });

    it('ignores invalid status filter and clamps pageSize to 50', async () => {
      const capturedParams = [];
      mockQueryFn = async (sql, params) => {
        if (sql.includes('COUNT(*)::int AS total')) {
          return { rows: [{ total: 100 }] };
        }
        capturedParams.push(params);
        return { rows: [] };
      };

      const res = await budgetService.listBudgets({
        userId: 1,
        role: 'OWNER',
        status: 'INVALID_STATUS',
        page: 2,
        pageSize: 999,
      });

      assert.strictEqual(res.filters.status, '');
      assert.strictEqual(res.pagination.pageSize, 50);
      assert.strictEqual(capturedParams[0][0], 50);
      assert.strictEqual(capturedParams[0][1], 50);
    });
  });

  describe('getBudgetDetails', () => {
    it('returns null for non-positive or invalid budgetId without querying DB', async () => {
      let called = false;
      mockQueryFn = async () => {
        called = true;
        return { rows: [] };
      };

      assert.strictEqual(await budgetService.getBudgetDetails('abc'), null);
      assert.strictEqual(await budgetService.getBudgetDetails(0), null);
      assert.strictEqual(called, false);
    });

    it('returns null when budget does not exist', async () => {
      mockQueryFn = async () => ({ rows: [] });
      assert.strictEqual(await budgetService.getBudgetDetails(999), null);
    });

    it('returns mapped budget, project, customer, design, and line items with computed totalCost', async () => {
      mockQueryFn = async (sql) => {
        if (sql.includes('FROM public.budgets b')) {
          return {
            rows: [
              {
                budget_id: '12',
                project_id: '5',
                design_id: '8',
                version_number: '1',
                approval_status: 'APPROVED',
                budget_notes: 'Includes steel frame',
                created_at: new Date('2026-11-18T10:00:00Z'),
                approved_at: new Date('2026-11-19T12:00:00Z'),
                project_code: 'SBL-2026-0005',
                project_name: 'Colombo Mall Sign',
                project_status: 'ACTIVE',
                project_address: 'Galle Rd, Colombo 03',
                customer_id: '3',
                customer_name: 'Dialog Axiata PLC',
                customer_email: 'procurement@dialog.lk',
                customer_phone: '0112345678',
                customer_address: 'Colombo 02',
                stage_id: '4',
                stage_order: '4',
                stage_name: 'BUDGET_AND_QUOTATION',
                design_version_number: '2',
                design_approval_status: 'APPROVED',
                prepared_by_name: 'Nimali Accounts',
                approved_by_name: 'Owner User',
              },
            ],
          };
        }
        if (sql.includes('FROM public.budget_items bi')) {
          return {
            rows: [
              {
                budget_item_id: '101',
                budget_id: '12',
                item_name: 'Acrylic Sheet',
                description: '5mm frosted',
                quantity: '4',
                unit_cost: '12500.00',
                total_cost: '50000.00',
                created_at: new Date('2026-11-18T10:05:00Z'),
              },
              {
                budget_item_id: '102',
                budget_id: '12',
                item_name: 'LED Modules',
                description: null,
                quantity: '20',
                unit_cost: '1000.00',
                total_cost: '20000.00',
                created_at: new Date('2026-11-18T10:06:00Z'),
              },
            ],
          };
        }
        return { rows: [] };
      };

      const detail = await budgetService.getBudgetDetails('12');
      assert.strictEqual(detail.budgetId, 12);
      assert.strictEqual(detail.versionNumber, 1);
      assert.strictEqual(detail.approvalStatus, 'APPROVED');
      assert.strictEqual(detail.itemCount, 2);
      assert.strictEqual(detail.totalCost, 70000);
      assert.strictEqual(detail.project.projectCode, 'SBL-2026-0005');
      assert.strictEqual(detail.customer.fullName, 'Dialog Axiata PLC');
      assert.strictEqual(detail.design.versionNumber, 2);
      assert.strictEqual(detail.items.length, 2);
      assert.strictEqual(detail.items[0].itemName, 'Acrylic Sheet');
    });
  });
});
