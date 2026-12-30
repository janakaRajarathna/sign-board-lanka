'use strict';

process.env.PGHOST = process.env.PGHOST || 'localhost';
process.env.PGPORT = process.env.PGPORT || '5432';
process.env.PGDATABASE = process.env.PGDATABASE || 'sign_board_lanka_erp';
process.env.PGUSER = process.env.PGUSER || 'signboard_app';
process.env.PGPASSWORD = process.env.PGPASSWORD || 'test';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const projectDocumentService = require('../../src/services/projectDocumentService');

describe('projectDocumentService security and validation', () => {
  it('blocks path traversal attempts in resolveSafeStoragePath', () => {
    assert.equal(projectDocumentService.resolveSafeStoragePath('../secret.txt'), null);
    assert.equal(projectDocumentService.resolveSafeStoragePath('../../.env'), null);
    assert.equal(projectDocumentService.resolveSafeStoragePath('sub/file.pdf'), null);
    assert.equal(projectDocumentService.resolveSafeStoragePath('sub\\file.pdf'), null);
    assert.equal(projectDocumentService.resolveSafeStoragePath(''), null);
    const ok = projectDocumentService.resolveSafeStoragePath('12345678-1234-1234-1234-1234567890ab.pdf');
    assert.ok(ok && ok.startsWith(projectDocumentService.STORAGE_DIR));
  });

  it('rejects unauthorized users and roles', async () => {
    await assert.rejects(
      () => projectDocumentService.listProjectDocuments({ userId: null, role: 'OWNER' }),
      (err) => err.statusCode === 401
    );
    await assert.rejects(
      () => projectDocumentService.listProjectDocuments({ userId: 1, role: 'ACCOUNTS' }),
      (err) => err.statusCode === 403
    );
  });

  it('validates projectId, category, and file before querying DB', async () => {
    await assert.rejects(
      () =>
        projectDocumentService.uploadProjectDocument({
          userId: 1,
          role: 'OWNER',
          projectId: 'invalid',
          category: 'BOGUS',
          file: null,
        }),
      (err) =>
        err.statusCode === 400 &&
        Boolean(err.fieldErrors.projectId) &&
        Boolean(err.fieldErrors.category) &&
        Boolean(err.fieldErrors.documentFile)
    );
  });

  it('rejects invalid documentId on download lookup', async () => {
    await assert.rejects(
      () => projectDocumentService.getProjectDocumentFile({ userId: 1, role: 'OWNER', documentId: 'bad' }),
      (err) => err.statusCode === 400
    );
  });
});
