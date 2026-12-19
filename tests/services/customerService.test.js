'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// ── Mock database before requiring customerService ─────────────────────────
const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');

let mockQueryFn = async () => ({ rows: [] });

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQueryFn(...args),
    connect: async () => {
      throw new Error('Real DB must not be called in unit tests');
    },
  },
};

const customerService = require('../../src/services/customerService');

function makeCustomerRow(overrides = {}) {
  return {
    customer_id: 1,
    full_name: 'Acme Signage Ltd',
    email: 'contact@acme.lk',
    phone: '+94771234567',
    address: '123 Galle Road, Colombo 03',
    is_active: true,
    project_count: 3,
    ...overrides,
  };
}

function makeProjectRow(overrides = {}) {
  return {
    project_id: 101,
    project_code: 'SBL-2026-0001',
    project_name: 'Main Fascia Board',
    project_status: 'ACTIVE',
    created_at: new Date('2026-02-01T10:00:00Z'),
    stage_id: 2,
    stage_order: 2,
    stage_name: 'SITE_VISIT',
    ...overrides,
  };
}

describe('customerService.listCustomers', () => {
  beforeEach(() => {
    mockQueryFn = async (sql) => {
      if (sql.includes('COUNT(*)::int AS total')) {
        return { rows: [{ total: 1 }] };
      }
      return { rows: [makeCustomerRow()] };
    };
  });

  it('defaults to ACTIVE status filter, page 1, and pageSize 15', async () => {
    const captured = [];
    mockQueryFn = async (sql, params) => {
      captured.push({ sql, params });
      if (sql.includes('COUNT(*)::int AS total')) {
        return { rows: [{ total: 1 }] };
      }
      return { rows: [makeCustomerRow()] };
    };

    const result = await customerService.listCustomers();

    assert.strictEqual(result.filters.status, 'ACTIVE');
    assert.strictEqual(result.filters.search, '');
    assert.strictEqual(result.pagination.page, 1);
    assert.strictEqual(result.pagination.pageSize, 15);
    assert.strictEqual(result.pagination.totalCount, 1);
    assert.strictEqual(result.customers.length, 1);
    assert.deepStrictEqual(result.customers[0], {
      customerId: 1,
      fullName: 'Acme Signage Ltd',
      email: 'contact@acme.lk',
      phone: '+94771234567',
      address: '123 Galle Road, Colombo 03',
      isActive: true,
      projectCount: 3,
    });

    assert.ok(captured[0].sql.includes('c.is_active = true'));
    assert.deepStrictEqual(captured[1].params.slice(-2), [15, 0]);
  });

  it('filters INACTIVE customers when status is INACTIVE', async () => {
    const captured = [];
    mockQueryFn = async (sql, params) => {
      captured.push({ sql, params });
      if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 1 }] };
      return { rows: [makeCustomerRow({ customer_id: 2, is_active: false, project_count: 0 })] };
    };

    const result = await customerService.listCustomers({ status: 'INACTIVE' });

    assert.strictEqual(result.filters.status, 'INACTIVE');
    assert.ok(captured[0].sql.includes('c.is_active = false'));
    assert.strictEqual(result.customers[0].isActive, false);
    assert.strictEqual(result.customers[0].projectCount, 0);
  });

  it('shows both active and inactive customers when status is ALL', async () => {
    const captured = [];
    mockQueryFn = async (sql, params) => {
      captured.push({ sql, params });
      if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 2 }] };
      return {
        rows: [
          makeCustomerRow({ customer_id: 1, is_active: true }),
          makeCustomerRow({ customer_id: 2, is_active: false }),
        ],
      };
    };

    const result = await customerService.listCustomers({ status: 'ALL' });

    assert.strictEqual(result.filters.status, 'ALL');
    assert.ok(!captured[0].sql.includes('c.is_active = true'));
    assert.ok(!captured[0].sql.includes('c.is_active = false'));
    assert.strictEqual(result.customers.length, 2);
  });

  it('falls back to ACTIVE when status filter is invalid', async () => {
    const captured = [];
    mockQueryFn = async (sql, params) => {
      captured.push({ sql, params });
      if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
      return { rows: [] };
    };

    const result = await customerService.listCustomers({ status: 'INVALID_STATUS' });
    assert.strictEqual(result.filters.status, 'ACTIVE');
    assert.ok(captured[0].sql.includes('c.is_active = true'));
  });

  it('searches full_name, email, and phone using parameterized ILIKE with escaped wildcards', async () => {
    const captured = [];
    mockQueryFn = async (sql, params) => {
      captured.push({ sql, params });
      if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
      return { rows: [] };
    };

    const payload = "50%_test'; DROP TABLE customers; --";
    const result = await customerService.listCustomers({ search: payload });

    const countSql = captured[0].sql;
    const countParams = captured[0].params;
    assert.ok(!countSql.includes('DROP TABLE'), 'Search must never be interpolated into SQL');
    assert.ok(countSql.includes('c.full_name ILIKE $1'));
    assert.ok(countSql.includes('c.email'));
    assert.ok(countSql.includes('c.phone'));
    assert.strictEqual(countParams[0], "%50\\%\\_test'; DROP TABLE customers; --%");
    assert.strictEqual(result.filters.search, payload);
  });

  it('clamps pageSize to maximum 100 and clamps out-of-range page before querying data', async () => {
    const calls = [];
    mockQueryFn = async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('COUNT(*)::int AS total')) {
        return { rows: [{ total: 25 }] };
      }
      return { rows: [makeCustomerRow()] };
    };

    const result = await customerService.listCustomers({ page: 99, pageSize: 500 });

    assert.strictEqual(calls.length, 2, 'Should run count query first, then single clamped data query');
    assert.ok(calls[0].sql.includes('COUNT(*)::int AS total'));
    assert.strictEqual(result.pagination.pageSize, 100);
    assert.strictEqual(result.pagination.totalPages, 1);
    assert.strictEqual(result.pagination.page, 1);
    assert.deepStrictEqual(calls[1].params.slice(-2), [100, 0]);
  });

  it('clamps extremely large valid page number before calculating OFFSET', async () => {
    const calls = [];
    mockQueryFn = async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('COUNT(*)::int AS total')) {
        return { rows: [{ total: 35 }] };
      }
      return { rows: [makeCustomerRow()] };
    };

    const result = await customerService.listCustomers({ page: 999999999, pageSize: 15 });

    assert.strictEqual(calls.length, 2);
    assert.strictEqual(result.pagination.totalPages, 3);
    assert.strictEqual(result.pagination.page, 3);
    const [limit, offset] = calls[1].params.slice(-2);
    assert.strictEqual(limit, 15);
    assert.strictEqual(offset, 30);
    assert.ok(Number.isSafeInteger(offset) && offset >= 0);
  });

  it('handles page number equal to or close to Number.MAX_SAFE_INTEGER without overflowing OFFSET', async () => {
    for (const hugePage of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1]) {
      const calls = [];
      mockQueryFn = async (sql, params) => {
        calls.push({ sql, params });
        if (sql.includes('COUNT(*)::int AS total')) {
          return { rows: [{ total: 40 }] };
        }
        return { rows: [makeCustomerRow()] };
      };

      const result = await customerService.listCustomers({ page: hugePage, pageSize: 15 });

      assert.strictEqual(calls.length, 2);
      assert.strictEqual(result.pagination.totalPages, 3);
      assert.strictEqual(result.pagination.page, 3);
      const offset = calls[1].params[calls[1].params.length - 1];
      assert.strictEqual(offset, 30);
      assert.ok(Number.isSafeInteger(offset) && offset >= 0, 'OFFSET must be a non-negative safe integer');
    }
  });

  it('handles empty customer result cleanly without executing a data query with huge OFFSET', async () => {
    const calls = [];
    mockQueryFn = async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ total: 0 }] };
    };

    const result = await customerService.listCustomers({ page: Number.MAX_SAFE_INTEGER, pageSize: 15 });

    assert.strictEqual(calls.length, 1, 'Should only execute count query when totalCount is 0');
    assert.strictEqual(result.pagination.page, 1);
    assert.strictEqual(result.pagination.totalPages, 1);
    assert.strictEqual(result.pagination.totalCount, 0);
    assert.deepStrictEqual(result.customers, []);
  });

  it('ensures OFFSET passed to DB is always a non-negative safe integer even for non-positive or malformed inputs', async () => {
    for (const badPage of [0, -10, 'abc', '9007199254740992']) {
      const calls = [];
      mockQueryFn = async (sql, params) => {
        calls.push({ sql, params });
        if (sql.includes('COUNT(*)::int AS total')) {
          return { rows: [{ total: 20 }] };
        }
        return { rows: [makeCustomerRow()] };
      };

      const result = await customerService.listCustomers({ page: badPage, pageSize: 15 });
      const offset = calls[1].params[calls[1].params.length - 1];
      assert.strictEqual(result.pagination.page, 1);
      assert.strictEqual(offset, 0);
      assert.ok(Number.isSafeInteger(offset) && offset >= 0);
    }
  });
});

describe('customerService.getCustomerDetails', () => {
  it('returns null without querying DB for invalid customerId', async () => {
    let called = false;
    mockQueryFn = async () => {
      called = true;
      return { rows: [] };
    };

    assert.strictEqual(await customerService.getCustomerDetails('abc'), null);
    assert.strictEqual(await customerService.getCustomerDetails('0'), null);
    assert.strictEqual(await customerService.getCustomerDetails(-5), null);
    assert.strictEqual(await customerService.getCustomerDetails(null), null);
    assert.strictEqual(called, false);
  });

  it('returns null when customer does not exist', async () => {
    mockQueryFn = async () => ({ rows: [] });
    const result = await customerService.getCustomerDetails(999);
    assert.strictEqual(result, null);
  });

  it('returns customer profile and full project history including completed and cancelled projects', async () => {
    const captured = [];
    mockQueryFn = async (sql, params) => {
      captured.push({ sql, params });
      if (sql.includes('FROM public.customers c')) {
        return { rows: [makeCustomerRow({ customer_id: 7, is_active: false })] };
      }
      return {
        rows: [
          makeProjectRow({ project_id: 12, project_code: 'SBL-2026-0012', project_status: 'ACTIVE' }),
          makeProjectRow({ project_id: 10, project_code: 'SBL-2025-0010', project_status: 'COMPLETED' }),
          makeProjectRow({ project_id: 8, project_code: 'SBL-2025-0008', project_status: 'CANCELLED' }),
        ],
      };
    };

    const result = await customerService.getCustomerDetails('7');

    assert.ok(result);
    assert.deepStrictEqual(result.customer, {
      customerId: 7,
      fullName: 'Acme Signage Ltd',
      email: 'contact@acme.lk',
      phone: '+94771234567',
      address: '123 Galle Road, Colombo 03',
      isActive: false,
    });
    assert.strictEqual(result.projects.length, 3);
    assert.deepStrictEqual(result.projects.map((p) => p.projectStatus), ['ACTIVE', 'COMPLETED', 'CANCELLED']);
    assert.strictEqual(captured[0].params[0], 7);
    assert.strictEqual(captured[1].params[0], 7);
    assert.ok(!captured[1].sql.includes("project_status = 'ACTIVE'"), 'Must include historical completed/cancelled projects');
    assert.ok(!captured[0].sql.includes('password_hash'), 'Must never select password hashes');
  });

  it('returns empty projects array for customer with no projects', async () => {
    mockQueryFn = async (sql) => {
      if (sql.includes('FROM public.customers c')) {
        return { rows: [makeCustomerRow({ customer_id: 15, email: null, phone: null, address: null })] };
      }
      return { rows: [] };
    };

    const result = await customerService.getCustomerDetails(15);

    assert.ok(result);
    assert.strictEqual(result.customer.customerId, 15);
    assert.strictEqual(result.customer.email, null);
    assert.deepStrictEqual(result.projects, []);
  });
});
