'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const ejs = require('ejs');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
const origDbCache = require.cache[databaseConfigPath];

let mockQueryHandler = async () => ({ rows: [] });
const mockClient = {
  query: async (sql, params) => mockQueryHandler(sql, params),
  release() {},
};

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: (sql, params) => mockQueryHandler(sql, params),
    connect: async () => mockClient,
  },
};

const userValidator = require('../../src/validators/userValidator');
const userService = require('../../src/services/userService');

describe('userValidator & userService (Users & Access)', () => {
  after(() => {
    if (origDbCache) require.cache[databaseConfigPath] = origDbCache;
    else delete require.cache[databaseConfigPath];
  });

  beforeEach(() => {
    mockQueryHandler = async () => ({ rows: [] });
  });

  it('validates staff registration input and rejects OWNER role or mismatched passwords', () => {
    const bad = userValidator.validateCreateUserInput({
      fullName: 'A',
      email: 'not-an-email',
      roleName: 'OWNER',
      password: 'short',
      confirmPassword: 'other',
    });
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.fullName);
    assert.ok(bad.errors.email);
    assert.ok(bad.errors.roleName);
    assert.ok(bad.errors.password);
    assert.ok(bad.errors.confirmPassword);

    const good = userValidator.validateCreateUserInput({
      fullName: '  Nimal Perera ',
      email: ' Nimal@SignBoard.lk ',
      roleName: 'PROJECT_MANAGER',
      password: 'StrongPassword123',
      confirmPassword: 'StrongPassword123',
    });
    assert.equal(good.valid, true);
    assert.equal(good.data.fullName, 'Nimal Perera');
    assert.equal(good.data.email, 'nimal@signboard.lk');
    assert.equal(good.data.roleName, 'PROJECT_MANAGER');
  });

  it('enforces OWNER-only access on listErpUsers, createErpUser, and setErpUserActive', async () => {
    await assert.rejects(
      () => userService.listErpUsers({ role: 'PROJECT_MANAGER' }),
      (err) => err.name === 'UserManagementError' && err.statusCode === 403
    );
    await assert.rejects(
      () => userService.createErpUser({ actorUserId: 2, role: 'ACCOUNTS', fullName: 'X', email: 'x@x.com', password: 'Password123', roleName: 'ACCOUNTS' }),
      (err) => err.name === 'UserManagementError' && err.statusCode === 403
    );
    await assert.rejects(
      () => userService.setErpUserActive({ actorUserId: 2, role: 'PROJECT_MANAGER', targetUserId: 3, isActive: false }),
      (err) => err.name === 'UserManagementError' && err.statusCode === 403
    );
  });

  it('hashes password with Argon2id and calls create_erp_user inside actor transaction', async () => {
    const executed = [];
    mockQueryHandler = async (sql, params) => {
      executed.push({ sql, params });
      if (sql.includes('create_erp_user')) {
        assert.match(params[2], /^\$argon2id\$/);
        return {
          rows: [{
            user_id: 12,
            full_name: params[0],
            email: params[1],
            role_name: params[3],
            is_active: true,
          }],
        };
      }
      return { rows: [] };
    };

    const created = await userService.createErpUser({
      actorUserId: 1,
      role: 'OWNER',
      fullName: 'Nimal Perera',
      email: 'nimal@signboard.lk',
      password: 'StrongPassword123',
      roleName: 'PROJECT_MANAGER',
    });

    assert.equal(created.userId, '12');
    assert.equal(created.roleName, 'PROJECT_MANAGER');
    assert.equal(created.isActive, true);
    assert.ok(executed.some((q) => q.sql.includes("set_config('app.current_user_id'")));
    assert.ok(executed.some((q) => q.sql === 'COMMIT'));
  });

  it('maps duplicate email (23505) to UserManagementError(409)', async () => {
    mockQueryHandler = async (sql) => {
      if (sql.includes('create_erp_user')) {
        const err = new Error('duplicate');
        err.code = '23505';
        throw err;
      }
      return { rows: [] };
    };

    await assert.rejects(
      () => userService.createErpUser({
        actorUserId: 1,
        role: 'OWNER',
        fullName: 'Nimal Perera',
        email: 'nimal@signboard.lk',
        password: 'StrongPassword123',
        roleName: 'ACCOUNTS',
      }),
      (err) => err.name === 'UserManagementError' && err.statusCode === 409
    );
  });

  it('renders views/users/index.ejs with XSS escaping and role options', async () => {
    const html = await ejs.renderFile(
      path.resolve(__dirname, '../../views/users/index.ejs'),
      {
        user: { userId: 1, fullName: 'Owner', role: 'OWNER' },
        csrfToken: 'csrf-123',
        users: [
          { userId: '2', fullName: '<script>alert(1)</script>', email: 'pm@test.lk', roleName: 'PROJECT_MANAGER', isActive: true },
        ],
        formValues: { fullName: '', email: '', roleName: 'PROJECT_MANAGER' },
        errors: {},
        formError: null,
        successMessage: null,
      }
    );

    assert.ok(html.includes('Register Project Manager or Accountant'));
    assert.ok(html.includes('value="PROJECT_MANAGER"'));
    assert.ok(html.includes('value="ACCOUNTS"'));
    assert.ok(html.includes('data-toggle-password="password"'));
    assert.ok(html.includes('data-toggle-password="confirmPassword"'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });
});
