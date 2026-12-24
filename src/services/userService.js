'use strict';

const argon2 = require('argon2');
const pool = require('../config/database');

class UserManagementError extends Error {
  constructor(message, { statusCode = 400, fieldErrors = {}, code = 'USER_MANAGEMENT_ERROR' } = {}) {
    super(message);
    this.name = 'UserManagementError';
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
    this.code = code;
  }
}

function parsePositiveId(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? String(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    return trimmed;
  }
  return null;
}

function assertOwner(role) {
  if (role !== 'OWNER') {
    throw new UserManagementError('Forbidden: only OWNER can manage ERP users.', {
      statusCode: 403,
      code: 'FORBIDDEN',
    });
  }
}

async function withOwnerTransaction(actorUserId, role, fn) {
  assertOwner(role);
  const actorId = parsePositiveId(actorUserId);
  if (!actorId) {
    throw new UserManagementError('Valid authenticated user is required.', { statusCode: 401 });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.current_user_id', $1, true)`, [actorId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function mapPgUserError(err) {
  if (err instanceof UserManagementError) return err;
  if (!err || typeof err !== 'object') return err;
  if (err.code === '23505') {
    return new UserManagementError('A user with this email address already exists.', {
      statusCode: 409,
      fieldErrors: { email: 'A user with this email address already exists.' },
      code: 'DUPLICATE_EMAIL',
    });
  }
  if (err.code === '42501') {
    return new UserManagementError(err.message || 'Forbidden', { statusCode: 403, code: 'FORBIDDEN' });
  }
  if (err.code === '22023') {
    return new UserManagementError(err.message || 'Invalid user input.', { statusCode: 400, code: 'INVALID_INPUT' });
  }
  if (err.code === 'P0002') {
    return new UserManagementError(err.message || 'User or role not found.', { statusCode: 404, code: 'NOT_FOUND' });
  }
  if (err.code === '42883') {
    return new UserManagementError(
      'User management database function (Migration 012) is not installed yet.',
      { statusCode: 500, code: 'MIGRATION_012_MISSING' }
    );
  }
  return err;
}

async function listErpUsers({ role } = {}) {
  assertOwner(role);
  const res = await pool.query(
    `SELECT u.user_id, u.full_name, u.email, u.is_active, r.role_name
       FROM public.users u
       JOIN public.roles r ON r.role_id = u.role_id
      ORDER BY
        CASE r.role_name
          WHEN 'OWNER' THEN 1
          WHEN 'PROJECT_MANAGER' THEN 2
          WHEN 'ACCOUNTS' THEN 3
          ELSE 4
        END ASC,
        u.full_name ASC,
        u.user_id ASC`
  );

  return (res.rows || []).map((row) => ({
    userId: String(row.user_id),
    fullName: row.full_name,
    email: row.email,
    roleName: row.role_name,
    isActive: Boolean(row.is_active),
  }));
}

async function createErpUser({ actorUserId, role, fullName, email, password, roleName } = {}) {
  assertOwner(role);
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });

  try {
    const row = await withOwnerTransaction(actorUserId, role, async (client) => {
      const res = await client.query(
        `SELECT user_id, full_name, email, role_name, is_active
           FROM public.create_erp_user($1, $2, $3, $4)`,
        [fullName, email, passwordHash, roleName]
      );
      return res.rows[0];
    });

    return {
      userId: String(row.user_id),
      fullName: row.full_name,
      email: row.email,
      roleName: row.role_name,
      isActive: Boolean(row.is_active),
    };
  } catch (err) {
    throw mapPgUserError(err);
  }
}

async function setErpUserActive({ actorUserId, role, targetUserId, isActive } = {}) {
  assertOwner(role);
  const parsedTargetId = parsePositiveId(targetUserId);
  if (!parsedTargetId) {
    throw new UserManagementError('Invalid user ID.', { statusCode: 400 });
  }

  try {
    const row = await withOwnerTransaction(actorUserId, role, async (client) => {
      const res = await client.query(
        `SELECT user_id, is_active FROM public.set_erp_user_active($1, $2)`,
        [parsedTargetId, Boolean(isActive)]
      );
      return res.rows[0];
    });

    return {
      userId: String(row.user_id),
      isActive: Boolean(row.is_active),
    };
  } catch (err) {
    throw mapPgUserError(err);
  }
}

module.exports = {
  UserManagementError,
  listErpUsers,
  createErpUser,
  setErpUserActive,
};
