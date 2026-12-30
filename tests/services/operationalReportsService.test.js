'use strict';

process.env.PGHOST = process.env.PGHOST || 'localhost';
process.env.PGPORT = process.env.PGPORT || '5432';
process.env.PGDATABASE = process.env.PGDATABASE || 'sign_board_lanka_erp';
process.env.PGUSER = process.env.PGUSER || 'signboard_app';
process.env.PGPASSWORD = process.env.PGPASSWORD || 'test';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const operationalReportsService = require('../../src/services/operationalReportsService');

describe('operationalReportsService helpers and authorization', () => {
  it('sanitizes CSV cells against formula injection and quotes special characters', () => {
    assert.equal(operationalReportsService.sanitizeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
    assert.equal(operationalReportsService.sanitizeCsvCell('+1+1'), "'+1+1");
    assert.equal(operationalReportsService.sanitizeCsvCell('Hello, "World"'), '"Hello, ""World"""');
    assert.equal(operationalReportsService.sanitizeCsvCell(null), '');
  });

  it('builds CSV content with CRLF line endings', () => {
    const csv = operationalReportsService.buildCsvContent(['A', 'B'], [['1', '2'], ['3', 'x,y']]);
    assert.equal(csv, 'A,B\r\n1,2\r\n3,"x,y"');
  });

  it('validates ISO date-only filter strings', () => {
    assert.equal(operationalReportsService.parseDateOnly('2026-12-30'), '2026-12-30');
    assert.equal(operationalReportsService.parseDateOnly('30-12-2026'), '');
    assert.equal(operationalReportsService.parseDateOnly('bad'), '');
  });

  it('rejects unauthorized users and ACCOUNTS role', async () => {
    await assert.rejects(
      () => operationalReportsService.getOperationalReport({ userId: null, role: 'OWNER', tab: 'projects' }),
      (err) => err.statusCode === 401
    );
    await assert.rejects(
      () => operationalReportsService.getOperationalReport({ userId: 1, role: 'ACCOUNTS', tab: 'projects' }),
      (err) => err.statusCode === 403
    );
  });
});
