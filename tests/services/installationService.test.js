'use strict';

process.env.PGHOST = process.env.PGHOST || 'localhost';
process.env.PGPORT = process.env.PGPORT || '5432';
process.env.PGDATABASE = process.env.PGDATABASE || 'sign_board_lanka_erp';
process.env.PGUSER = process.env.PGUSER || 'signboard_app';
process.env.PGPASSWORD = process.env.PGPASSWORD || 'test';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const installationService = require('../../src/services/installationService');

describe('installationService validation, parsing, and authorization', () => {
  it('parses YYYY-MM-DD and datetime-local strings into Asia/Colombo ISO timestamps', () => {
    assert.equal(installationService.parseInstallationDate('2026-12-30'), '2026-12-30T03:30:00.000Z');
    assert.equal(installationService.parseInstallationDate('2026-12-30T14:30'), '2026-12-30T09:00:00.000Z');
    assert.equal(installationService.parseInstallationDate(''), null);
    assert.equal(installationService.parseInstallationDate('not-a-date'), null);
  });

  it('rejects missing/unauthorized users and roles', async () => {
    await assert.rejects(
      () => installationService.scheduleInstallation({ userId: null, role: 'OWNER', projectId: 1, installationDate: '2026-12-30' }),
      (err) => err.statusCode === 401
    );
    await assert.rejects(
      () => installationService.scheduleInstallation({ userId: 1, role: 'ACCOUNTS', projectId: 1, installationDate: '2026-12-30' }),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      () => installationService.verifyInstallation({ userId: 2, role: 'PROJECT_MANAGER', installationId: 1 }),
      (err) => err.statusCode === 403
    );
  });

  it('validates projectId, installationDate, and field lengths before touching DB', async () => {
    await assert.rejects(
      () =>
        installationService.scheduleInstallation({
          userId: 1,
          role: 'OWNER',
          projectId: 'bad',
          installationDate: 'bad',
          teamDetails: 'x'.repeat(2005),
          notes: 'y'.repeat(2005),
        }),
      (err) =>
        err.statusCode === 400 &&
        Boolean(err.fieldErrors.projectId) &&
        Boolean(err.fieldErrors.installationDate) &&
        Boolean(err.fieldErrors.teamDetails) &&
        Boolean(err.fieldErrors.notes)
    );
  });

  it('requires a non-empty cancellation reason', async () => {
    await assert.rejects(
      () => installationService.cancelInstallation({ userId: 1, role: 'PROJECT_MANAGER', installationId: 1, cancellationReason: '   ' }),
      (err) => err.statusCode === 400 && Boolean(err.fieldErrors.cancellationReason)
    );
  });

  it('rejects invalid installation IDs on update, complete, cancel, and verify', async () => {
    for (const fn of [
      () => installationService.updateInstallation({ userId: 1, role: 'OWNER', installationId: 'abc', installationDate: '2026-12-30' }),
      () => installationService.markInstallationCompleted({ userId: 1, role: 'OWNER', installationId: 0 }),
      () => installationService.cancelInstallation({ userId: 1, role: 'OWNER', installationId: -5, cancellationReason: 'No access' }),
      () => installationService.verifyInstallation({ userId: 1, role: 'OWNER', installationId: 'xyz' }),
    ]) {
      await assert.rejects(fn, (err) => err.statusCode === 400);
    }
  });
});
