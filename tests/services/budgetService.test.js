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
      assert.strictEqual(res.budgets[0].totalCostDecimal, '145000.50');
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

    it('preserves exact large aggregate totals and rejects invalid aggregate decimals', async () => {
      const baseRow = {
        budget_id: '10', project_id: '5', design_id: '3', version_number: '2',
        approval_status: 'APPROVED', created_at: new Date('2026-11-20T08:00:00Z'),
        project_code: 'SBL-2026-0005', project_name: 'Colombo Mall Sign',
        project_status: 'ACTIVE', customer_name: 'Dialog Axiata PLC',
        stage_order: '4', stage_name: 'BUDGET_AND_QUOTATION',
        prepared_by_name: 'Accounts User', item_count: '91',
        total_cost: '90999999999999.09',
      };
      mockQueryFn = async (sql) => sql.includes('COUNT(*)::int AS total')
        ? { rows: [{ total: 1 }] }
        : { rows: [baseRow] };

      const result = await budgetService.listBudgets({ userId: 1, role: 'OWNER' });
      assert.strictEqual(result.budgets[0].totalCostDecimal, '90999999999999.09');
      assert.strictEqual(Number.isFinite(result.budgets[0].totalCost), true);

      mockQueryFn = async (sql) => sql.includes('COUNT(*)::int AS total')
        ? { rows: [{ total: 1 }] }
        : { rows: [{ ...baseRow, total_cost: '12.345' }] };

      await assert.rejects(
        () => budgetService.listBudgets({ userId: 1, role: 'OWNER' }),
        (err) => err.statusCode === 500 && /aggregate total_cost/.test(err.message)
      );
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
    const ownerActor = { userId: 1, role: 'OWNER' };

    it('rejects missing actor, invalid userId, PROJECT_MANAGER, and unknown roles with 403 before querying DB', async () => {
      let called = false;
      mockQueryFn = async () => {
        called = true;
        return { rows: [] };
      };

      const unauthorizedActors = [
        undefined,
        null,
        {},
        { userId: 0, role: 'OWNER' },
        { userId: 'abc', role: 'ACCOUNTS' },
        { userId: 2, role: 'PROJECT_MANAGER' },
        { userId: 4, role: 'VIEWER' },
      ];

      for (const actor of unauthorizedActors) {
        await assert.rejects(
          () => budgetService.getBudgetDetails('12', actor),
          (err) => err.statusCode === 403
        );
      }

      // Authorization must run before parsing budgetId
      await assert.rejects(
        () => budgetService.getBudgetDetails('abc', { userId: 2, role: 'PROJECT_MANAGER' }),
        (err) => err.statusCode === 403
      );
      assert.strictEqual(called, false);
    });

    it('returns null for non-positive or invalid budgetId without querying DB', async () => {
      let called = false;
      mockQueryFn = async () => {
        called = true;
        return { rows: [] };
      };

      assert.strictEqual(await budgetService.getBudgetDetails('abc', ownerActor), null);
      assert.strictEqual(await budgetService.getBudgetDetails(0, ownerActor), null);
      assert.strictEqual(called, false);
    });

    it('returns null when budget does not exist', async () => {
      mockQueryFn = async () => ({ rows: [] });
      assert.strictEqual(await budgetService.getBudgetDetails(999, ownerActor), null);
    });

    it('returns mapped budget, project, customer, design, and line items with exact totalCost and totalCostDecimal', async () => {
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

      const detail = await budgetService.getBudgetDetails('12', ownerActor);
      assert.strictEqual(detail.budgetId, 12);
      assert.strictEqual(detail.versionNumber, 1);
      assert.strictEqual(detail.approvalStatus, 'APPROVED');
      assert.strictEqual(detail.itemCount, 2);
      assert.strictEqual(detail.totalCost, 70000);
      assert.strictEqual(detail.totalCostDecimal, '70000.00');
      assert.strictEqual(detail.project.projectCode, 'SBL-2026-0005');
      assert.strictEqual(detail.customer.fullName, 'Dialog Axiata PLC');
      assert.strictEqual(detail.design.versionNumber, 2);
      assert.strictEqual(detail.items.length, 2);
      assert.strictEqual(detail.items[0].itemName, 'Acrylic Sheet');
    });

    it('sums NUMERIC(14,2) boundary values and large sums accurately with BigInt and rejects invalid DB totals', async () => {
      const sampleHeader = {
        budget_id: '12',
        project_id: '5',
        design_id: '8',
        version_number: '1',
        approval_status: 'DRAFT',
        created_at: new Date('2026-11-18T10:00:00Z'),
        project_code: 'SBL-2026-0005',
        project_name: 'Mega Project',
        project_status: 'ACTIVE',
        customer_id: '3',
        customer_name: 'Customer X',
        stage_id: '4',
        stage_order: '4',
        stage_name: 'BUDGET_AND_QUOTATION',
        design_version_number: '1',
        design_approval_status: 'APPROVED',
        prepared_by_name: 'Accounts User',
      };

      // Values above NUMERIC(12,2) max (9,999,999,999.99) and summing past Number.MAX_SAFE_INTEGER cents
      mockQueryFn = async (sql) => {
        if (sql.includes('FROM public.budgets b')) return { rows: [sampleHeader] };
        if (sql.includes('FROM public.budget_items bi')) {
          return {
            rows: [
              { budget_item_id: '1', item_name: 'A', quantity: '1', unit_cost: '1', total_cost: '999999999999.99' },
              { budget_item_id: '2', item_name: 'B', quantity: '1', unit_cost: '1', total_cost: '999999999999.99' },
              { budget_item_id: '3', item_name: 'C', quantity: '1', unit_cost: '1', total_cost: '0.02' },
            ],
          };
        }
        return { rows: [] };
      };

      const bigDetail = await budgetService.getBudgetDetails(12, ownerActor);
      assert.strictEqual(bigDetail.totalCostDecimal, '2000000000000.00');
      assert.strictEqual(bigDetail.totalCost, 2000000000000);

      // Safe-integer cent boundary: 90,071,992,547,409.91 + 0.02 = 90,071,992,547,409.93
            // 91 individually valid NUMERIC(14,2) values.
      // Aggregate cents exceed Number.MAX_SAFE_INTEGER.
      mockQueryFn = async (sql) => {
        if (sql.includes('FROM public.budgets b')) {
          return { rows: [sampleHeader] };
        }

        if (sql.includes('FROM public.budget_items bi')) {
          return {
            rows: Array.from({ length: 91 }, (_, index) => ({
              budget_item_id: String(index + 1),
              item_name: `Boundary ${index + 1}`,
              quantity: '1',
              unit_cost: '1',
              total_cost: '999999999999.99',
            })),
          };
        }

        return { rows: [] };
      };

      const boundaryDetail = await budgetService.getBudgetDetails(12, ownerActor);

      assert.strictEqual(
        boundaryDetail.totalCostDecimal,
        '90999999999999.09'
      );
      assert.strictEqual(typeof boundaryDetail.totalCost, 'number');
      assert.strictEqual(Number.isFinite(boundaryDetail.totalCost), true);

      // Corrupt decimal values (including JS Number inputs) must throw 500 instead of silently becoming 0
      const invalidTotals = [null, '', 'abc', '-10.00', '12.345', 'NaN', 100.5, 0];
      for (const badTotal of invalidTotals) {
        mockQueryFn = async (sql) => {
          if (sql.includes('FROM public.budgets b')) return { rows: [sampleHeader] };
          if (sql.includes('FROM public.budget_items bi')) {
            return {
              rows: [{ budget_item_id: '1', item_name: 'Bad', quantity: '1', unit_cost: '1', total_cost: badTotal }],
            };
          }
          return { rows: [] };
        };

        await assert.rejects(
          () => budgetService.getBudgetDetails(12, ownerActor),
          (err) => err.statusCode === 500 && /total_cost/.test(err.message)
        );
      }
    });
  });
});
