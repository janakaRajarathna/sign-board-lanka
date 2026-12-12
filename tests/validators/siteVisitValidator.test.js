'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseColomboVisitDate,
  formatDateInputColombo,
  validateSiteVisitInput,
  validateCancelSiteVisitInput,
  detectImageMagicBytes,
} = require('../../src/validators/siteVisitValidator');

describe('siteVisitValidator', () => {
  it('parses valid Asia/Colombo date and rejects invalid calendar dates', () => {
    const ok = parseColomboVisitDate('2026-12-01');
    assert.strictEqual(ok.valid, true);
    assert.strictEqual(ok.dateInput, '2026-12-01');
    assert.ok(ok.isoString);
    assert.strictEqual(formatDateInputColombo(ok.isoString), '2026-12-01');

    const bad = parseColomboVisitDate('2026-02-30');
    assert.strictEqual(bad.valid, false);

    const empty = parseColomboVisitDate('');
    assert.strictEqual(empty.valid, false);
  });

  it('requires visitDate and siteAddress on create, allows optional fields', () => {
    const missing = validateSiteVisitInput({}, { mode: 'create' });
    assert.strictEqual(missing.valid, false);
    assert.ok(missing.errors.visitDate);
    assert.ok(missing.errors.siteAddress);

    const valid = validateSiteVisitInput(
      { visitDate: '2026-12-05', siteAddress: '123 Galle Rd, Colombo 03' },
      { mode: 'create' }
    );
    assert.strictEqual(valid.valid, true);
    assert.strictEqual(valid.data.visitStatus, 'SCHEDULED');
    assert.strictEqual(valid.data.siteAddress, '123 Galle Rd, Colombo 03');
    assert.strictEqual(valid.data.timeSlot, null);
    assert.strictEqual(valid.data.requirements, null);
    assert.strictEqual(valid.data.measurements, null);
    assert.strictEqual(valid.data.visitNotes, null);
  });

  it('prevents reverting a COMPLETED visit back to SCHEDULED on edit', () => {
    const res = validateSiteVisitInput(
      {
        visitDate: '2026-12-05',
        siteAddress: '123 Galle Rd',
        visitStatus: 'SCHEDULED',
      },
      { mode: 'edit', currentStatus: 'COMPLETED' }
    );
    assert.strictEqual(res.valid, false);
    assert.ok(res.errors.visitStatus);
  });

  it('requires non-empty cancellation reason within 500 chars', () => {
    assert.strictEqual(validateCancelSiteVisitInput({}).valid, false);
    assert.strictEqual(validateCancelSiteVisitInput({ reason: '   ' }).valid, false);
    assert.strictEqual(validateCancelSiteVisitInput({ reason: 'x'.repeat(501) }).valid, false);
    const ok = validateCancelSiteVisitInput({ reason: 'Client postponed' });
    assert.strictEqual(ok.valid, true);
    assert.strictEqual(ok.data.reason, 'Client postponed');
  });

  it('detects JPEG, PNG, and WebP magic bytes and rejects spoofed buffers', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP')]);
    const fake = Buffer.from('not-an-image-at-all');

    assert.strictEqual(detectImageMagicBytes(jpeg), 'image/jpeg');
    assert.strictEqual(detectImageMagicBytes(png), 'image/png');
    assert.strictEqual(detectImageMagicBytes(webp), 'image/webp');
    assert.strictEqual(detectImageMagicBytes(fake), null);
  });
});
