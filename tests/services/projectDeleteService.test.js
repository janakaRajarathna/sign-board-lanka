'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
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

const projectService = require('../../src/services/projectService');

describe('projectService.deleteProject', () => {
  after(() => {
    if (origDbCache) require.cache[databaseConfigPath] = origDbCache;
    else delete require.cache[databaseConfigPath];
  });

  beforeEach(() => {
    mockQueryHandler = async () => ({ rows: [] });
  });

  it('deletes project via public.delete_project inside actor transaction', async () => {
    const executed = [];
    mockQueryHandler = async (sql, params) => {
      executed.push({ sql, params });
      if (sql.includes('public.delete_project')) {
        return { rows: [{ project_id: 15, project_code: 'SBL-2026-0015' }] };
      }
      return { rows: [] };
    };

    const res = await projectService.deleteProject(15, 1);
    assert.deepStrictEqual(res, { projectId: 15, projectCode: 'SBL-2026-0015' });
    assert.ok(executed.some((q) => q.sql.includes("set_config('app.current_user_id'")));
    assert.ok(executed.some((q) => q.sql === 'COMMIT'));
  });

  it('maps 23503 (has operational/financial records) to ProjectDeletionError(409) and rolls back', async () => {
    const executed = [];
    mockQueryHandler = async (sql, params) => {
      executed.push({ sql, params });
      if (sql.includes('public.delete_project')) {
        const err = new Error('Cannot delete project (SBL-2026-0015) because it has operational or financial records.');
        err.code = '23503';
        throw err;
      }
      return { rows: [] };
    };

    await assert.rejects(
      () => projectService.deleteProject(15, 1),
      (err) => err.name === 'ProjectDeletionError' && err.statusCode === 409 && err.code === 'PROJECT_HAS_RECORDS'
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
  });
});
