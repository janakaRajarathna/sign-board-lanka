'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
let mockQueryFn = async () => ({ rows: [] });
let mockConnectFn = null;
let mockClientQueryFn = async () => ({ rows: [] });
let mockClientReleased = false;

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQueryFn(...args),
    connect: async () => {
      if (mockConnectFn) {
        return mockConnectFn();
      }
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

const financeFoundationService = require('../../src/services/financeFoundationService');

describe('financeFoundationService', () => {
  let executedQueries;

  beforeEach(() => {
    executedQueries = [];
    mockConnectFn = null;
    mockClientReleased = false;
    mockQueryFn = async (sql, params) => {
      executedQueries.push({ target: 'pool', sql, params });
      return { rows: [] };
    };
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ target: 'client', sql, params });
      return { rows: [] };
    };
  });

  it('rejects PROJECT_MANAGER on getFinanceSettings, listFinanceSettingHistory, and upsertFinanceSettings with 403', async () => {
    await assert.rejects(
      () => financeFoundationService.getFinanceSettings({ userId: 2, role: 'PROJECT_MANAGER' }),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      () => financeFoundationService.listFinanceSettingHistory({ userId: 2, role: 'PROJECT_MANAGER' }),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      () =>
        financeFoundationService.upsertFinanceSettings({
          userId: 2,
          role: 'PROJECT_MANAGER',
          payload: { currencyCode: 'LKR', dateFormat: 'DD/MM/YYYY', paymentMethods: ['CASH'] },
        }),
      (err) => err.statusCode === 403
    );
  });

  it('rejects ACCOUNTS on upsertFinanceSettings with 403 but allows read operations', async () => {
    const settings = await financeFoundationService.getFinanceSettings({ userId: 3, role: 'ACCOUNTS' });
    assert.strictEqual(settings.isConfigured, false);
    assert.strictEqual(settings.currencyCode, 'LKR');
    assert.strictEqual(settings.dateFormat, 'DD/MM/YYYY');
    assert.strictEqual(settings.taxEnabled, false);
    assert.deepStrictEqual(settings.paymentMethods, ['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER']);

    await assert.rejects(
      () =>
        financeFoundationService.upsertFinanceSettings({
          userId: 3,
          role: 'ACCOUNTS',
          payload: { currencyCode: 'LKR', dateFormat: 'DD/MM/YYYY', paymentMethods: ['CASH'] },
        }),
      (err) => err.statusCode === 403
    );
  });

  it('upsertFinanceSettings runs inside actor transaction, upserts singleton row, and records audit without inserting into setting_history', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ target: 'client', sql, params });
      if (sql.includes('FROM public.finance_settings') && sql.includes('FOR UPDATE')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO public.finance_settings')) {
        return {
          rows: [
            {
              settings_id: 1,
              tax_enabled: true,
              tax_name: 'VAT',
              tax_rate: '18.0000',
              tax_effective_from: '2026-05-01',
              currency_code: 'LKR',
              date_format: 'DD/MM/YYYY',
              payment_terms: 'Net 14',
              payment_methods: ['CASH', 'BANK_TRANSFER'],
              updated_by: 1,
              updated_at: '2026-12-09T10:00:00Z',
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO public.finance_audit_history')) {
        return { rows: [{ audit_id: 10 }] };
      }
      return { rows: [] };
    };

    const saved = await financeFoundationService.upsertFinanceSettings({
      userId: 1,
      role: 'OWNER',
      payload: {
        taxEnabled: true,
        taxName: 'VAT',
        taxRate: '18',
        taxEffectiveFrom: '2026-05-01',
        currencyCode: 'LKR',
        dateFormat: 'DD/MM/YYYY',
        paymentTerms: 'Net 14',
        paymentMethods: ['CASH', 'BANK_TRANSFER'],
        reason: 'Enable VAT',
      },
    });

    assert.strictEqual(saved.isConfigured, true);
    assert.strictEqual(saved.taxEnabled, true);
    assert.strictEqual(saved.taxRate, 18);
    assert.strictEqual(mockClientReleased, true);

    assert.ok(executedQueries.some((q) => q.sql === 'BEGIN'));
    assert.ok(
      executedQueries.some(
        (q) => q.sql.includes("set_config('app.current_user_id'") && q.params[0] === '1'
      )
    );
    assert.ok(executedQueries.some((q) => q.sql.includes('INSERT INTO public.finance_audit_history')));
    assert.ok(!executedQueries.some((q) => q.sql.includes('INSERT INTO public.finance_setting_history')));
    assert.ok(executedQueries.some((q) => q.sql === 'COMMIT'));
  });

  it('rolls back transaction and maps DB 42501 error to 403 when trigger rejects', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ target: 'client', sql, params });
      if (sql.includes('INSERT INTO public.finance_settings')) {
        const err = new Error('Only an active OWNER may change Finance Settings');
        err.code = '42501';
        throw err;
      }
      return { rows: [] };
    };

    await assert.rejects(
      () =>
        financeFoundationService.upsertFinanceSettings({
          userId: 1,
          role: 'OWNER',
          payload: {
            taxEnabled: false,
            currencyCode: 'LKR',
            dateFormat: 'DD/MM/YYYY',
            paymentMethods: ['CASH'],
          },
        }),
      (err) => err.statusCode === 403
    );

    assert.strictEqual(mockClientReleased, true);
    assert.ok(executedQueries.some((q) => q.sql === 'ROLLBACK'));
    assert.ok(!executedQueries.some((q) => q.sql === 'COMMIT'));
  });

  it('listFinanceSettingHistory returns paginated snapshots', async () => {
    mockQueryFn = async (sql) => {
      if (sql.includes('COUNT(*)')) {
        return { rows: [{ total_count: 1 }] };
      }
      return {
        rows: [
          {
            history_id: 5,
            settings_id: 1,
            tax_enabled: false,
            tax_name: null,
            tax_rate: null,
            tax_effective_from: null,
            currency_code: 'LKR',
            date_format: 'DD/MM/YYYY',
            payment_terms: null,
            payment_methods: ['CASH'],
            changed_by: 1,
            changed_by_name: 'System Owner',
            changed_at: '2026-12-09T10:00:00Z',
          },
        ],
      };
    };

    const result = await financeFoundationService.listFinanceSettingHistory({
      userId: 3,
      role: 'ACCOUNTS',
      page: 1,
      pageSize: 10,
    });

    assert.strictEqual(result.pagination.totalCount, 1);
    assert.strictEqual(result.items.length, 1);
    assert.strictEqual(result.items[0].changedByName, 'System Owner');
  });

  it('allocateDocumentNumber calls next_finance_document_number($1) on the provided transaction client', async () => {
    const fakeClient = {
      query: async (sql, params) => {
        executedQueries.push({ target: 'client', sql, params });
        return { rows: [{ document_number: 'SBL-INV-0001' }] };
      },
    };

    const num = await financeFoundationService.allocateDocumentNumber(fakeClient, 'invoice');
    assert.strictEqual(num, 'SBL-INV-0001');
    assert.strictEqual(executedQueries[0].params[0], 'INVOICE');

    await assert.rejects(
      () => financeFoundationService.allocateDocumentNumber(fakeClient, 'UNKNOWN_TYPE'),
      (err) => err.statusCode === 400
    );
  });

  it('mapFinanceDbError maps PostgreSQL codes accurately without leaking 42501 internals', () => {
    const rawPermErr = new Error('permission denied for relation finance_settings (internal PG detail)');
    rawPermErr.code = '42501';
    const mapped42501 = financeFoundationService.mapFinanceDbError(rawPermErr);
    assert.strictEqual(mapped42501.statusCode, 403);
    assert.strictEqual(mapped42501.message, 'Forbidden: you do not have permission to perform this Finance action.');
    assert.ok(!mapped42501.message.includes('relation finance_settings'));
    assert.strictEqual(mapped42501.cause, rawPermErr);

    assert.strictEqual(financeFoundationService.mapFinanceDbError({ code: '23505' }).statusCode, 409);
    assert.strictEqual(financeFoundationService.mapFinanceDbError({ code: '23514' }).statusCode, 400);
    assert.strictEqual(financeFoundationService.mapFinanceDbError({ code: '22023' }).statusCode, 400);
    assert.strictEqual(financeFoundationService.mapFinanceDbError({ code: 'XX000' }).statusCode, 500);
  });

  it('withFinanceActorTransaction maps db.connect() failures without attempting ROLLBACK or release()', async () => {
    const connErr = new Error('ECONNREFUSED');
    connErr.code = 'ECONNREFUSED';
    mockConnectFn = async () => {
      throw connErr;
    };

    await assert.rejects(
      () => financeFoundationService.withFinanceActorTransaction(1, async () => 'ok', 'DB unavailable'),
      (err) => err.statusCode === 500 && err.message === 'DB unavailable' && err.cause === connErr
    );
    assert.strictEqual(executedQueries.length, 0);
  });

  it('recordFinanceAudit uses active transaction actor exclusively and rejects unregistered clients with 403', async () => {
    await financeFoundationService.withFinanceActorTransaction(7, async (client) => {
      await financeFoundationService.recordFinanceAudit(client, {
        entityType: 'FINANCE_SETTINGS',
        entityId: '1',
        actionType: 'UPDATE',
      });

      const insertCall = executedQueries.find((q) => q.sql.includes('INSERT INTO public.finance_audit_history'));
      assert.ok(insertCall);
      assert.strictEqual(insertCall.params[6], '7');

      await assert.rejects(
        () =>
          financeFoundationService.recordFinanceAudit(client, {
            entityType: '',
            entityId: '1',
            actionType: 'UPDATE',
          }),
        (err) => err.statusCode === 400
      );
    });

    const unregisteredClient = {
      query: async () => ({ rows: [{ audit_id: 99 }] }),
    };

    await assert.rejects(
      () =>
        financeFoundationService.recordFinanceAudit(unregisteredClient, {
          entityType: 'FINANCE_SETTINGS',
          entityId: '1',
          actionType: 'UPDATE',
          changedBy: 1,
        }),
      (err) => err.statusCode === 403
    );

    await assert.rejects(
      () =>
        financeFoundationService.recordFinanceAudit(unregisteredClient, {
          entityType: 'FINANCE_SETTINGS',
          entityId: '1',
          actionType: 'UPDATE',
        }),
      (err) => err.statusCode === 403
    );
  });

  it('serializes simultaneous first-time upsertFinanceSettings saves via pg_advisory_xact_lock (one CREATE, one UPDATE)', async () => {
    let settingsRow = null;
    const settingHistory = [];
    const auditHistory = [];
    let lockHeld = false;
    const lockWaiters = [];

    const acquireLock = () =>
      new Promise((resolve) => {
        if (!lockHeld) {
          lockHeld = true;
          resolve();
        } else {
          lockWaiters.push(resolve);
        }
      });

    const releaseLock = () => {
      if (lockWaiters.length > 0) {
        const next = lockWaiters.shift();
        next();
      } else {
        lockHeld = false;
      }
    };

    mockConnectFn = async () => {
      let stagedSettings = null;
      let stagedAudit = null;
      let holdsLock = false;
      let txActor = null;

      return {
        query: async (sql, params) => {
          if (sql === 'BEGIN') return { rows: [] };
          if (sql.includes("set_config('app.current_user_id'")) {
            txActor = Number(params[0]);
            return { rows: [] };
          }
          if (sql.includes('pg_advisory_xact_lock')) {
            await acquireLock();
            holdsLock = true;
            return { rows: [{ pg_advisory_xact_lock: '' }] };
          }
          if (sql.includes('FROM public.finance_settings') && sql.includes('FOR UPDATE')) {
            // Yield a microtask so any unlocked concurrent caller would race here if not serialized
            await new Promise((r) => setTimeout(r, 10));
            return { rows: settingsRow ? [settingsRow] : [] };
          }
          if (sql.includes('INSERT INTO public.finance_settings')) {
            stagedSettings = {
              settings_id: 1,
              tax_enabled: params[0],
              tax_name: params[1],
              tax_rate: params[2],
              tax_effective_from: params[3],
              currency_code: params[4],
              date_format: params[5],
              payment_terms: params[6],
              payment_methods: params[7],
              updated_by: params[8],
              updated_at: '2026-12-09T10:00:00Z',
            };
            return { rows: [stagedSettings] };
          }
          if (sql.includes('INSERT INTO public.finance_audit_history')) {
            stagedAudit = {
              audit_id: auditHistory.length + 1,
              entity_type: params[0],
              entity_id: params[1],
              action_type: params[2],
              old_values: params[3] ? JSON.parse(params[3]) : null,
              new_values: params[4] ? JSON.parse(params[4]) : null,
              reason: params[5],
              changed_by: params[6] ?? txActor,
            };
            return { rows: [stagedAudit] };
          }
          if (sql === 'COMMIT') {
            if (stagedSettings) {
              settingsRow = stagedSettings;
              settingHistory.push({ ...stagedSettings, history_id: settingHistory.length + 1 });
            }
            if (stagedAudit) {
              auditHistory.push(stagedAudit);
            }
            if (holdsLock) {
              holdsLock = false;
              releaseLock();
            }
            return { rows: [] };
          }
          if (sql === 'ROLLBACK') {
            if (holdsLock) {
              holdsLock = false;
              releaseLock();
            }
            return { rows: [] };
          }
          return { rows: [] };
        },
        release: () => {},
      };
    };

    const [res1, res2] = await Promise.all([
      financeFoundationService.upsertFinanceSettings({
        userId: 1,
        role: 'OWNER',
        payload: {
          taxEnabled: false,
          currencyCode: 'LKR',
          dateFormat: 'DD/MM/YYYY',
          paymentMethods: ['CASH'],
          reason: 'First save',
        },
      }),
      financeFoundationService.upsertFinanceSettings({
        userId: 1,
        role: 'OWNER',
        payload: {
          taxEnabled: true,
          taxName: 'VAT',
          taxRate: '18',
          taxEffectiveFrom: '2026-05-01',
          currencyCode: 'LKR',
          dateFormat: 'DD/MM/YYYY',
          paymentMethods: ['CASH', 'BANK_TRANSFER'],
          reason: 'Second save',
        },
      }),
    ]);

    assert.strictEqual(res1.isConfigured, true);
    assert.strictEqual(res2.isConfigured, true);
    assert.strictEqual(settingHistory.length, 2);
    assert.strictEqual(auditHistory.length, 2);
    assert.strictEqual(auditHistory[0].action_type, 'CREATE');
    assert.strictEqual(auditHistory[0].old_values, null);
    assert.strictEqual(auditHistory[1].action_type, 'UPDATE');
    assert.ok(auditHistory[1].old_values !== null);
  });

  it('preserves PostgreSQL DATE calendar value 2026-05-01 without UTC shift across settings, history, and audit snapshots', async () => {
    // node-postgres parses DATE columns into local-midnight Date objects (e.g. 2026-05-01T00:00:00+05:30 -> 2026-04-30T18:30:00.000Z)
    const pgLocalMidnightOld = new Date(2026, 4, 1);
    const pgLocalMidnightNew = new Date(2026, 5, 15);
    let capturedAuditParams = null;

    mockQueryFn = async (sql) => {
      if (sql.includes('FROM public.finance_settings fs')) {
        return {
          rows: [
            {
              settings_id: 1,
              tax_enabled: true,
              tax_name: 'VAT',
              tax_rate: '18.0000',
              tax_effective_from: pgLocalMidnightOld,
              currency_code: 'LKR',
              date_format: 'DD/MM/YYYY',
              payment_terms: 'Net 14',
              payment_methods: ['CASH'],
              updated_by: 1,
              updated_by_name: 'Owner',
              updated_at: '2026-12-09T10:00:00Z',
            },
          ],
        };
      }
      if (sql.includes('COUNT(*)::int AS total_count')) {
        return { rows: [{ total_count: 1 }] };
      }
      if (sql.includes('FROM public.finance_setting_history fsh')) {
        return {
          rows: [
            {
              history_id: 1,
              settings_id: 1,
              tax_enabled: true,
              tax_name: 'VAT',
              tax_rate: '18.0000',
              tax_effective_from: pgLocalMidnightOld,
              currency_code: 'LKR',
              date_format: 'DD/MM/YYYY',
              payment_terms: 'Net 14',
              payment_methods: ['CASH'],
              changed_by: 1,
              changed_by_name: 'Owner',
              changed_at: '2026-12-09T10:00:00Z',
            },
          ],
        };
      }
      return { rows: [] };
    };

    mockClientQueryFn = async (sql, params) => {
      if (sql.includes('FROM public.finance_settings') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              settings_id: 1,
              tax_enabled: true,
              tax_name: 'VAT',
              tax_rate: '18.0000',
              tax_effective_from: pgLocalMidnightOld,
              currency_code: 'LKR',
              date_format: 'DD/MM/YYYY',
              payment_terms: 'Net 14',
              payment_methods: ['CASH'],
              updated_by: 1,
              updated_at: '2026-12-09T10:00:00Z',
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO public.finance_settings')) {
        return {
          rows: [
            {
              settings_id: 1,
              tax_enabled: true,
              tax_name: 'VAT',
              tax_rate: '15.0000',
              tax_effective_from: pgLocalMidnightNew,
              currency_code: 'LKR',
              date_format: 'DD/MM/YYYY',
              payment_terms: 'Net 14',
              payment_methods: ['CASH'],
              updated_by: 1,
              updated_at: '2026-12-10T10:00:00Z',
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO public.finance_audit_history')) {
        capturedAuditParams = params;
        return { rows: [{ audit_id: 22 }] };
      }
      return { rows: [] };
    };

    const current = await financeFoundationService.getFinanceSettings({ userId: 1, role: 'OWNER' });
    assert.strictEqual(current.taxEffectiveFrom, '2026-05-01');

    const history = await financeFoundationService.listFinanceSettingHistory({ userId: 1, role: 'OWNER' });
    assert.strictEqual(history.items[0].taxEffectiveFrom, '2026-05-01');

    const updated = await financeFoundationService.upsertFinanceSettings({
      userId: 1,
      role: 'OWNER',
      payload: {
        taxEnabled: true,
        taxName: 'VAT',
        taxRate: '15',
        taxEffectiveFrom: '2026-06-15',
        currencyCode: 'LKR',
        dateFormat: 'DD/MM/YYYY',
        paymentTerms: 'Net 14',
        paymentMethods: ['CASH'],
      },
    });
    assert.strictEqual(updated.taxEffectiveFrom, '2026-06-15');

    const oldSnapshot = JSON.parse(capturedAuditParams[3]);
    const newSnapshot = JSON.parse(capturedAuditParams[4]);
    assert.strictEqual(oldSnapshot.taxEffectiveFrom, '2026-05-01');
    assert.strictEqual(newSnapshot.taxEffectiveFrom, '2026-06-15');
  });

  it('getFinanceSettings maps database errors safely without exposing raw PostgreSQL details', async () => {
    mockQueryFn = async () => {
      const pgErr = new Error('relation "public.finance_settings" does not exist at character 42');
      pgErr.code = '42P01';
      throw pgErr;
    };

    await assert.rejects(
      () => financeFoundationService.getFinanceSettings({ userId: 1, role: 'OWNER' }),
      (err) => {
        assert.strictEqual(err.name, 'FinanceError');
        assert.strictEqual(err.statusCode, 500);
        assert.strictEqual(err.message, 'Unable to load Finance Settings.');
        assert.ok(!err.message.includes('finance_settings'));
        assert.ok(!err.message.includes('42P01'));
        return true;
      }
    );
  });

  it('withFinanceActorTransaction and recordFinanceAudit support canonical BIGINT actor strings up to 9223372036854775807 and reject invalid/out-of-range IDs', async () => {
    const maxBigInt = '9223372036854775807';
    const aboveMax = '9223372036854775808';
    const largeActor = '9007199254740993';

    for (const actorInput of [5, largeActor, maxBigInt]) {
      executedQueries = [];
      const expectedActor = String(actorInput);
      const res = await financeFoundationService.withFinanceActorTransaction(actorInput, async (client, trustedActorId) => {
        assert.strictEqual(trustedActorId, expectedActor);
        await financeFoundationService.recordFinanceAudit(client, {
          entityType: 'PAYMENT',
          entityId: '501',
          actionType: 'CREATE',
        });
        return trustedActorId;
      });
      assert.strictEqual(res, expectedActor);

      const setConfigCall = executedQueries.find((q) => q.sql.includes("set_config('app.current_user_id'"));
      assert.ok(setConfigCall);
      assert.strictEqual(setConfigCall.params[0], expectedActor);

      const auditCall = executedQueries.find((q) => q.sql.includes('INSERT INTO public.finance_audit_history'));
      assert.ok(auditCall);
      assert.strictEqual(auditCall.params[6], expectedActor);
      assert.ok(executedQueries.some((q) => q.sql === 'COMMIT'));
      assert.strictEqual(mockClientReleased, true);
    }

    for (const badId of [aboveMax, 0, '0', -1, '-5', '12.34', 'abc', null, undefined]) {
      executedQueries = [];
      await assert.rejects(
        () => financeFoundationService.withFinanceActorTransaction(badId, async () => 'ok'),
        (err) => err.name === 'FinanceError' && err.statusCode === 401
      );
      assert.strictEqual(executedQueries.length, 0);
    }

    // Rollback and release remain intact on error with BIGINT actor
    executedQueries = [];
    await assert.rejects(
      () =>
        financeFoundationService.withFinanceActorTransaction(largeActor, async () => {
          throw new financeFoundationService.FinanceError('Boom', { statusCode: 409 });
        }),
      (err) => err.statusCode === 409 && err.message === 'Boom'
    );
    assert.ok(executedQueries.some((q) => q.sql === 'ROLLBACK'));
    assert.strictEqual(mockClientReleased, true);
  });
});
