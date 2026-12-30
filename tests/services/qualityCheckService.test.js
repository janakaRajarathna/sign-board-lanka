'use strict';

process.env.PGHOST = process.env.PGHOST || 'localhost';
process.env.PGPORT = process.env.PGPORT || '5432';
process.env.PGDATABASE = process.env.PGDATABASE || 'sign_board_lanka_erp';
process.env.PGUSER = process.env.PGUSER || 'signboard_app';
process.env.PGPASSWORD = process.env.PGPASSWORD || 'test';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const qualityCheckService = require('../../src/services/qualityCheckService');

describe('qualityCheckService validation and authorization', () => {
  it('rejects missing/unauthorized users and roles', async () => {
    await assert.rejects(
      () => qualityCheckService.recordQualityCheck({ userId: null, role: 'PROJECT_MANAGER', projectId: 1, result: 'PASS' }),
      (err) => err.statusCode === 401
    );
    await assert.rejects(
      () => qualityCheckService.recordQualityCheck({ userId: 1, role: 'ACCOUNTS', projectId: 1, result: 'PASS' }),
      (err) => err.statusCode === 403
    );
  });

  it('validates projectId and result before querying database', async () => {
    await assert.rejects(
      () => qualityCheckService.recordQualityCheck({ userId: 1, role: 'PROJECT_MANAGER', projectId: 'abc', result: 'MAYBE' }),
      (err) =>
        err.statusCode === 400 &&
        Boolean(err.fieldErrors.projectId) &&
        Boolean(err.fieldErrors.result)
    );
  });

  it('enforces max remarks length', async () => {
    await assert.rejects(
      () =>
        qualityCheckService.recordQualityCheck({
          userId: 1,
          role: 'OWNER',
          projectId: 1,
          result: 'FAIL',
          remarks: 'x'.repeat(2005),
        }),
      (err) => err.statusCode === 400 && Boolean(err.fieldErrors.remarks)
    );
  });
});
