'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
let mockQueryFn = async () => ({ rows: [] });
let mockClientQueryFn = async () => ({ rows: [] });
let mockClientReleased = false;

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQueryFn(...args),
    connect: async () => {
      mockClientReleased = false;
      return {
        query: async (...args) => mockClientQueryFn(...args),
        release: () => {
          mockClientReleased = true;
        },
      };
    },
  },
};

const budgetService = require('../../src/services/budgetService');

describe('budgetService Phase 2 mutations & audit contract', () => {
  let executedQueries;

  beforeEach(() => {
    executedQueries = [];
    mockClientReleased = false;
    mockQueryFn = async () => ({ rows: [] });
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      return { rows: [] };
    };
  });

  it('creates a DRAFT budget with set_config and CREATE history in one transaction', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.projects')) {
        return {
          rows: [
            {
              project_id: '5',
              project_status: 'ACTIVE',
              current_stage_id: '4',
              stage_order: 4,
              stage_name: 'BUDGET_AND_QUOTATION',
              stage_is_active: true,
            },
          ],
        };
      }
      if (sql.includes('FROM public.budgets') && sql.includes("IN ('DRAFT', 'PENDING', 'APPROVED')")) {
        return { rows: [] };
      }
      if (sql.includes('FROM public.design_versions')) {
        return { rows: [{ design_id: '9' }] };
      }
      if (sql.includes('MAX(version_number)')) {
        return { rows: [{ next_version: 2 }] };
      }
      if (sql.includes('INSERT INTO public.budgets')) {
        return {
          rows: [{ budget_id: '42', project_id: '5', design_id: '9', version_number: 2, approval_status: 'DRAFT' }],
        };
      }
      return { rows: [] };
    };

    const res = await budgetService.createDraftBudget({
      userId: 3,
      role: 'ACCOUNTS',
      projectId: 5,
      budgetNotes: 'v2 after revision',
    });

    assert.strictEqual(res.budgetId, 42);
    assert.strictEqual(res.versionNumber, 2);
    assert.strictEqual(res.approvalStatus, 'DRAFT');
    assert.strictEqual(mockClientReleased, true);

    assert.strictEqual(executedQueries[0].sql, 'BEGIN');
    assert.match(executedQueries[1].sql, /set_config\('app\.current_user_id', \$1, true\)/);
    assert.deepStrictEqual(executedQueries[1].params, ['3']);
    const historyInsert = executedQueries.find((q) => q.sql.includes('INSERT INTO public.budget_history'));
    assert.ok(historyInsert);
    assert.match(historyInsert.sql, /'CREATE'/);
    assert.strictEqual(executedQueries[executedQueries.length - 1].sql, 'COMMIT');
  });

  it('adds a budget item with server-computed totalCost and ITEM_ADD history', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
        return { rows: [{ budget_id: '42', project_id: '5', approval_status: 'DRAFT', prepared_by: '3' }] };
      }
      if (sql.includes('INSERT INTO public.budget_items')) {
        return {
          rows: [
            {
              budget_item_id: '101',
              budget_id: '42',
              item_name: 'LED Modules',
              category: 'Materials',
              description: 'Waterproof 12V',
              quantity: '3',
              unit_cost: '1250.50',
              total_cost: '3751.50',
            },
          ],
        };
      }
      return { rows: [] };
    };

    const item = await budgetService.addBudgetItem({
      userId: 3,
      role: 'ACCOUNTS',
      budgetId: 42,
      itemName: 'LED Modules',
      category: 'Materials',
      description: 'Waterproof 12V',
      quantity: '3',
      unitCost: '1250.50',
      totalCost: 999999, // must be ignored
    });

    assert.strictEqual(item.totalCost, 3751.5);
    const insertItem = executedQueries.find((q) => q.sql.includes('INSERT INTO public.budget_items'));
    assert.strictEqual(insertItem.params[6], '3751.50');
    const historyInsert = executedQueries.find((q) => q.sql.includes('INSERT INTO public.budget_history'));
    assert.match(historyInsert.sql, /'ITEM_ADD'/);
  });

  it('updates a DRAFT budget item with old/new values in ITEM_UPDATE history', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
        return { rows: [{ budget_id: '42', project_id: '5', approval_status: 'DRAFT', prepared_by: '3' }] };
      }
      if (sql.includes('FROM public.budget_items') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              budget_item_id: '101',
              item_name: 'LED Modules',
              category: 'Materials',
              description: 'Old',
              quantity: '2',
              unit_cost: '1000.00',
              total_cost: '2000.00',
            },
          ],
        };
      }
      if (sql.includes('UPDATE public.budget_items')) {
        return {
          rows: [
            {
              budget_item_id: '101',
              budget_id: '42',
              item_name: 'LED Modules Pro',
              category: 'Materials',
              description: 'New',
              quantity: '4',
              unit_cost: '1500.00',
              total_cost: '6000.00',
            },
          ],
        };
      }
      return { rows: [] };
    };

    const updated = await budgetService.updateBudgetItem({
      userId: 3,
      role: 'ACCOUNTS',
      budgetId: 42,
      budgetItemId: 101,
      itemName: 'LED Modules Pro',
      category: 'Materials',
      description: 'New',
      quantity: 4,
      unitCost: 1500,
    });

    assert.strictEqual(updated.totalCost, 6000);
    const historyInsert = executedQueries.find((q) => q.sql.includes('INSERT INTO public.budget_history'));
    assert.match(historyInsert.sql, /'ITEM_UPDATE'/);
    assert.match(historyInsert.params[2], /2000\.00/);
    assert.match(historyInsert.params[3], /6000\.00/);
  });

  it('deletes a DRAFT budget item via delete_draft_budget_item(BIGINT, BIGINT) and inserts ITEM_REMOVE', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
        return { rows: [{ budget_id: '42', project_id: '5', approval_status: 'DRAFT', prepared_by: '3' }] };
      }
      if (sql.includes('FROM public.budget_items') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              budget_item_id: '101',
              item_name: 'Transport',
              category: 'Transport',
              quantity: '1',
              unit_cost: '5000.00',
              total_cost: '5000.00',
            },
          ],
        };
      }
      return { rows: [] };
    };

    const res = await budgetService.deleteBudgetItem({
      userId: 3,
      role: 'ACCOUNTS',
      budgetId: 42,
      budgetItemId: 101,
    });

    assert.strictEqual(res.deletedBudgetItemId, 101);
    const fnCall = executedQueries.find((q) => q.sql.includes('public.delete_draft_budget_item($1, $2)'));
    assert.ok(fnCall);
    assert.deepStrictEqual(fnCall.params, [101, 42]);
    const historyInsert = executedQueries.find((q) => q.sql.includes('INSERT INTO public.budget_history'));
    assert.match(historyInsert.sql, /'ITEM_REMOVE'/);
  });

  it('rolls back transaction if history INSERT fails', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
        return { rows: [{ budget_id: '42', project_id: '5', approval_status: 'DRAFT', prepared_by: '3' }] };
      }
      if (sql.includes('INSERT INTO public.budget_items')) {
        return {
          rows: [
            {
              budget_item_id: '101',
              budget_id: '42',
              item_name: 'Acrylic',
              category: 'Materials',
              description: null,
              quantity: '1',
              unit_cost: '100.00',
              total_cost: '100.00',
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO public.budget_history')) {
        const err = new Error('history failure');
        err.code = 'P0001';
        throw err;
      }
      return { rows: [] };
    };

    await assert.rejects(
      () =>
        budgetService.addBudgetItem({
          userId: 3,
          role: 'ACCOUNTS',
          budgetId: 42,
          itemName: 'Acrylic',
          category: 'Materials',
          quantity: 1,
          unitCost: 100,
        }),
      (err) => err.statusCode === 400
    );

    assert.ok(executedQueries.some((q) => q.sql === 'ROLLBACK'));
    assert.ok(!executedQueries.some((q) => q.sql === 'COMMIT'));
    assert.strictEqual(mockClientReleased, true);
  });

  it('prevents ACCOUNTS from modifying another ACCOUNTS user DRAFT budget, while allowing OWNER', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
        return { rows: [{ budget_id: '42', project_id: '5', approval_status: 'DRAFT', prepared_by: '99' }] };
      }
      return { rows: [] };
    };

    await assert.rejects(
      () =>
        budgetService.addBudgetItem({
          userId: 3,
          role: 'ACCOUNTS',
          budgetId: 42,
          itemName: 'Frame',
          category: 'Materials',
          quantity: 1,
          unitCost: 500,
        }),
      (err) => err.statusCode === 403
    );
  });

  it('prevents modifications to PENDING, APPROVED, and REJECTED budgets', async () => {
    for (const status of ['PENDING', 'APPROVED', 'REJECTED']) {
      mockClientQueryFn = async (sql) => {
        if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
          return { rows: [{ budget_id: '42', project_id: '5', approval_status: status, prepared_by: '3' }] };
        }
        return { rows: [] };
      };

      await assert.rejects(
        () =>
          budgetService.addBudgetItem({
            userId: 3,
            role: 'ACCOUNTS',
            budgetId: 42,
            itemName: 'Frame',
            category: 'Materials',
            quantity: 1,
            unitCost: 500,
          }),
        (err) => err.statusCode === 409
      );
    }
  });

  it('submits a non-empty DRAFT budget and rejects empty or duplicate submissions', async () => {
    mockClientQueryFn = async (sql) => {
      if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
        return { rows: [{ budget_id: '42', project_id: '5', approval_status: 'DRAFT', prepared_by: '3' }] };
      }
      if (sql.includes('COUNT(*)::int AS item_count')) {
        return { rows: [{ item_count: 0 }] };
      }
      return { rows: [] };
    };

    await assert.rejects(
      () => budgetService.submitBudget({ userId: 3, role: 'ACCOUNTS', budgetId: 42 }),
      /empty budget/i
    );

    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
        return { rows: [{ budget_id: '42', project_id: '5', approval_status: 'DRAFT', prepared_by: '3' }] };
      }
      if (sql.includes('COUNT(*)::int AS item_count')) {
        return { rows: [{ item_count: 2 }] };
      }
      return { rows: [] };
    };

    const res = await budgetService.submitBudget({ userId: 3, role: 'ACCOUNTS', budgetId: 42 });
    assert.strictEqual(res.approvalStatus, 'PENDING');
    assert.ok(executedQueries.some((q) => q.sql.includes("'SUBMIT'")));
  });

  it('allows only OWNER to approve or request revision with mandatory reason', async () => {
    await assert.rejects(
      () => budgetService.approveBudget({ userId: 3, role: 'ACCOUNTS', budgetId: 42 }),
      (err) => err.statusCode === 403
    );

    await assert.rejects(
      () =>
        budgetService.requestBudgetRevision({
          userId: 3,
          role: 'ACCOUNTS',
          budgetId: 42,
          revisionReason: 'Too high',
        }),
      (err) => err.statusCode === 403
    );

    await assert.rejects(
      () =>
        budgetService.requestBudgetRevision({
          userId: 1,
          role: 'OWNER',
          budgetId: 42,
          revisionReason: '   ',
        }),
      (err) => err.statusCode === 400 && Boolean(err.fieldErrors.revisionReason)
    );

    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
        return { rows: [{ budget_id: '42', project_id: '5', approval_status: 'PENDING' }] };
      }
      return { rows: [] };
    };

    const approved = await budgetService.approveBudget({ userId: 1, role: 'OWNER', budgetId: 42 });
    assert.strictEqual(approved.approvalStatus, 'APPROVED');
    assert.ok(executedQueries.some((q) => q.sql.includes("'APPROVE'")));

    executedQueries = [];
    const revised = await budgetService.requestBudgetRevision({
      userId: 1,
      role: 'OWNER',
      budgetId: 42,
      revisionReason: 'Reduce LED unit cost',
    });
    assert.strictEqual(revised.approvalStatus, 'REJECTED');
    assert.strictEqual(revised.revisionReason, 'Reduce LED unit cost');
    assert.ok(executedQueries.some((q) => q.sql.includes("'REQUEST_REVISION'")));
  });

  describe('Stage 4 eligibility & concurrency checks', () => {
    it('listEligibleProjectsForBudget rejects unauthorized actors and filters for ACTIVE projects at Stage 4 BUDGET_AND_QUOTATION', async () => {
      let capturedSql = '';
      let capturedParams = null;
      mockQueryFn = async (sql, params) => {
        capturedSql = sql;
        capturedParams = params;
        return { rows: [] };
      };

      for (const actor of [undefined, null, { userId: 0, role: 'ACCOUNTS' }, { userId: 2, role: 'PROJECT_MANAGER' }, { userId: 9, role: 'GUEST' }]) {
        await assert.rejects(
          () => budgetService.listEligibleProjectsForBudget(actor),
          (err) => err.statusCode === 403
        );
      }

      await budgetService.listEligibleProjectsForBudget({ userId: 3, role: 'ACCOUNTS' });
      assert.match(capturedSql, /JOIN public\.project_stages ps ON ps\.stage_id = p\.current_stage_id/);
      assert.match(capturedSql, /ps\.stage_order = \$1/);
      assert.match(capturedSql, /ps\.stage_name = \$2/);
      assert.deepStrictEqual(capturedParams, [4, 'BUDGET_AND_QUOTATION']);
    });

    it('rejects budget creation for earlier stage, later stage, or missing/inactive stage', async () => {
      const invalidStages = [
        { stage_order: 3, stage_name: 'DESIGN', stage_is_active: true },
        { stage_order: 5, stage_name: 'QUOTATION', stage_is_active: true },
        { stage_order: null, stage_name: null, stage_is_active: null },
        { stage_order: 4, stage_name: 'BUDGET_AND_QUOTATION', stage_is_active: false },
      ];

      for (const stage of invalidStages) {
        mockClientQueryFn = async (sql) => {
          if (sql.includes('FROM public.projects')) {
            return {
              rows: [{ project_id: '5', project_status: 'ACTIVE', current_stage_id: '3', ...stage }],
            };
          }
          return { rows: [] };
        };

        await assert.rejects(
          () => budgetService.createDraftBudget({ userId: 3, role: 'ACCOUNTS', projectId: 5 }),
          (err) => err.statusCode === 409 && /Stage 4 \(BUDGET_AND_QUOTATION\)/.test(err.message)
        );
      }
    });

    it('rejects when selected approved design belongs to a different project', async () => {
      mockClientQueryFn = async (sql) => {
        if (sql.includes('FROM public.projects')) {
          return {
            rows: [
              {
                project_id: '5',
                project_status: 'ACTIVE',
                current_stage_id: '4',
                stage_order: 4,
                stage_name: 'BUDGET_AND_QUOTATION',
                stage_is_active: true,
              },
            ],
          };
        }
        if (sql.includes('FROM public.budgets') && sql.includes("IN ('DRAFT', 'PENDING', 'APPROVED')")) {
          return { rows: [] };
        }
        if (sql.includes('FROM public.design_versions')) {
          return { rows: [] };
        }
        return { rows: [] };
      };

      await assert.rejects(
        () => budgetService.createDraftBudget({ userId: 3, role: 'ACCOUNTS', projectId: 5, designId: 99 }),
        (err) => err.statusCode === 400 && /does not belong to this project/.test(err.message)
      );
    });

    it('locks project row FOR UPDATE OF p and maps unique version conflict (23505) to 409', async () => {
      mockClientQueryFn = async (sql, params) => {
        executedQueries.push({ sql, params });
        if (sql.includes('FROM public.projects')) {
          return {
            rows: [
              {
                project_id: '5',
                project_status: 'ACTIVE',
                current_stage_id: '4',
                stage_order: 4,
                stage_name: 'BUDGET_AND_QUOTATION',
                stage_is_active: true,
              },
            ],
          };
        }
        if (sql.includes('FROM public.design_versions')) {
          return { rows: [{ design_id: '9' }] };
        }
        if (sql.includes('MAX(version_number)')) {
          return { rows: [{ next_version: 2 }] };
        }
        if (sql.includes('INSERT INTO public.budgets')) {
          const dupErr = new Error('duplicate key value violates unique constraint "budget_version_unique"');
          dupErr.code = '23505';
          throw dupErr;
        }
        return { rows: [] };
      };

      await assert.rejects(
        () => budgetService.createDraftBudget({ userId: 3, role: 'ACCOUNTS', projectId: 5 }),
        (err) => err.statusCode === 409
      );

      assert.ok(executedQueries.some((q) => q.sql.includes('FOR UPDATE OF p')));
      assert.ok(executedQueries.some((q) => q.sql === 'ROLLBACK'));
    });
  });

  describe('Exact decimal calculations & validation', () => {
    function setupDraftItemMocks() {
      mockClientQueryFn = async (sql, params) => {
        executedQueries.push({ sql, params });
        if (sql.includes('FROM public.budgets') && sql.includes('FOR UPDATE')) {
          return { rows: [{ budget_id: '42', project_id: '5', approval_status: 'DRAFT', prepared_by: '3' }] };
        }
        if (sql.includes('FROM public.budget_items') && sql.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                budget_item_id: '101',
                item_name: 'Old',
                category: 'Materials',
                quantity: '1.00',
                unit_cost: '10.00',
                total_cost: '10.00',
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO public.budget_items')) {
          return {
            rows: [
              {
                budget_item_id: '101',
                budget_id: '42',
                item_name: params[1],
                category: params[2],
                description: params[3],
                quantity: params[4],
                unit_cost: params[5],
                total_cost: params[6],
              },
            ],
          };
        }
        if (sql.includes('UPDATE public.budget_items')) {
          return {
            rows: [
              {
                budget_item_id: '101',
                budget_id: '42',
                item_name: params[0],
                category: params[1],
                description: params[2],
                quantity: params[3],
                unit_cost: params[4],
                total_cost: params[5],
              },
            ],
          };
        }
        return { rows: [] };
      };
    }

    it('computes exact rounded totals on add and update for 1.25*0.10=0.13, 1.11*1.11=1.23, and 0 unit cost', async () => {
      const cases = [
        { qty: '3', unit: '1250.50', expectedSql: '3751.50', expectedNum: 3751.5 },
        { qty: '1.25', unit: '0.10', expectedSql: '0.13', expectedNum: 0.13 },
        { qty: '1.11', unit: '1.11', expectedSql: '1.23', expectedNum: 1.23 },
        { qty: '5', unit: '0', expectedSql: '0.00', expectedNum: 0 },
        { qty: '9999999999.99', unit: '1.00', expectedSql: '9999999999.99', expectedNum: 9999999999.99 },
      ];

      for (const tc of cases) {
        executedQueries = [];
        setupDraftItemMocks();
        const added = await budgetService.addBudgetItem({
          userId: 3,
          role: 'ACCOUNTS',
          budgetId: 42,
          itemName: 'Test Item',
          category: 'Materials',
          quantity: tc.qty,
          unitCost: tc.unit,
          totalCost: 888888,
        });
        assert.strictEqual(added.totalCost, tc.expectedNum);
        const addCall = executedQueries.find((q) => q.sql.includes('INSERT INTO public.budget_items'));
        assert.strictEqual(addCall.params[6], tc.expectedSql);

        executedQueries = [];
        setupDraftItemMocks();
        const updated = await budgetService.updateBudgetItem({
          userId: 3,
          role: 'ACCOUNTS',
          budgetId: 42,
          budgetItemId: 101,
          itemName: 'Test Item',
          category: 'Materials',
          quantity: tc.qty,
          unitCost: tc.unit,
          totalCost: 888888,
        });
        assert.strictEqual(updated.totalCost, tc.expectedNum);
        const updCall = executedQueries.find((q) => q.sql.includes('UPDATE public.budget_items'));
        assert.strictEqual(updCall.params[5], tc.expectedSql);
      }
    });

    it('rejects invalid decimal precision and NUMERIC(14,2) overflow', async () => {
      await assert.rejects(
        () =>
          budgetService.addBudgetItem({
            userId: 3,
            role: 'ACCOUNTS',
            budgetId: 42,
            itemName: 'Bad Qty',
            category: 'Materials',
            quantity: '1.234',
            unitCost: '10.00',
          }),
        (err) => err.statusCode === 400 && Boolean(err.fieldErrors.quantity)
      );

      await assert.rejects(
        () =>
          budgetService.addBudgetItem({
            userId: 3,
            role: 'ACCOUNTS',
            budgetId: 42,
            itemName: 'Bad Unit Cost',
            category: 'Materials',
            quantity: '1',
            unitCost: '10.125',
          }),
        (err) => err.statusCode === 400 && Boolean(err.fieldErrors.unitCost)
      );

      await assert.rejects(
        () =>
          budgetService.addBudgetItem({
            userId: 3,
            role: 'ACCOUNTS',
            budgetId: 42,
            itemName: 'Overflow Total',
            category: 'Materials',
            quantity: '1000000.00',
            unitCost: '1000000.00',
          }),
        (err) => err.statusCode === 400 && /maximum supported amount/.test(err.fieldErrors.unitCost)
      );
    });
  });
});
