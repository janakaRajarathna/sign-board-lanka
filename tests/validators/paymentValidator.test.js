'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_REFERENCE_NUMBER_LEN,
  MAX_NOTES_LEN,
  MAX_REASON_LEN,
  validateRecordPaymentInput,
  validateRequestReversalInput,
  validateReviewReversalInput,
  validateReversalReason,
  validateReversalReviewNotes,
  parsePositiveInteger,
  parseScaledDecimal,
  parseUuidV4,
  parseOptionalColomboPaymentDate,
} = require('../../src/validators/paymentValidator');

const VALID_UUID_V4 = '550e8400-e29b-41d4-a716-446655440000';

describe('paymentValidator', () => {
  it('validates positive safe-integer project IDs', () => {
    assert.strictEqual(parsePositiveInteger(1), 1);
    assert.strictEqual(parsePositiveInteger('42'), 42);
    assert.strictEqual(parsePositiveInteger(0), null);
    assert.strictEqual(parsePositiveInteger(-5), null);
    assert.strictEqual(parsePositiveInteger(1.5), null);
    assert.strictEqual(parsePositiveInteger(Number.MAX_SAFE_INTEGER + 1), null);
    assert.strictEqual(parsePositiveInteger('abc'), null);
  });

  it('validates positive payment amounts up to 2 decimal places within NUMERIC(12,2)', () => {
    assert.strictEqual(parseScaledDecimal('0.01'), 1n);
    assert.strictEqual(parseScaledDecimal('1500.5'), 150050n);
    assert.strictEqual(parseScaledDecimal('9999999999.99'), 999999999999n);

    assert.strictEqual(parseScaledDecimal('0'), null);
    assert.strictEqual(parseScaledDecimal('0.00'), null);
    assert.strictEqual(parseScaledDecimal('-10.00'), null);
    assert.strictEqual(parseScaledDecimal('10.123'), null);
    assert.strictEqual(parseScaledDecimal('10000000000.00'), null);
  });

  it('validates a complete payment record with all required and optional fields', () => {
    const result = validateRecordPaymentInput({
      projectId: '12',
      amount: '25000.5',
      paymentType: 'advance',
      paymentMethod: 'bank_transfer',
      paymentDate: '2026-12-15T10:30',
      referenceNumber: '  TXN-2026-001  ',
      notes: '  Initial advance received  ',
      idempotencyKey: VALID_UUID_V4.toUpperCase(),
    });

    assert.strictEqual(result.valid, true);
    assert.deepStrictEqual(result.fieldErrors, {});
    assert.strictEqual(result.value.projectId, '12');
    assert.strictEqual(result.value.amount, '25000.50');
    assert.strictEqual(result.value.amountScaled, 2500050n);
    assert.strictEqual(result.value.paymentType, 'ADVANCE');
    assert.strictEqual(result.value.paymentMethod, 'BANK_TRANSFER');
    assert.strictEqual(result.value.paymentDate, '2026-12-15T10:30:00+05:30');
    assert.strictEqual(result.value.referenceNumber, 'TXN-2026-001');
    assert.strictEqual(result.value.notes, 'Initial advance received');
    assert.strictEqual(result.value.idempotencyKey, VALID_UUID_V4);
  });

  it('accepts omitted optional fields on payment recording', () => {
    for (const paymentType of ['ADVANCE', 'FINAL']) {
      for (const paymentMethod of ['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER']) {
        const result = validateRecordPaymentInput({
          projectId: 5,
          amount: 100,
          paymentType,
          paymentMethod,
          idempotencyKey: VALID_UUID_V4,
        });
        assert.strictEqual(result.valid, true);
        assert.strictEqual(result.value.paymentDate, null);
        assert.strictEqual(result.value.referenceNumber, null);
        assert.strictEqual(result.value.notes, null);
      }
    }
  });

  it('rejects invalid paymentType, paymentMethod, amount, projectId, and UUID v4 idempotencyKey', () => {
    const bad = validateRecordPaymentInput({
      projectId: 0,
      amount: '0.00',
      paymentType: 'PARTIAL',
      paymentMethod: 'CARD',
      idempotencyKey: '550e8400-e29b-11d4-a716-446655440000', // UUID v1, not v4
    });

    assert.strictEqual(bad.valid, false);
    assert.ok(bad.fieldErrors.projectId);
    assert.ok(bad.fieldErrors.amount);
    assert.ok(bad.fieldErrors.paymentType);
    assert.ok(bad.fieldErrors.paymentMethod);
    assert.ok(bad.fieldErrors.idempotencyKey);
    assert.strictEqual(parseUuidV4('not-a-uuid'), null);
  });

  it('validates optional paymentDate in Colombo timezone and rejects invalid or future dates', () => {
    const dateOnly = parseOptionalColomboPaymentDate('2026-12-01');
    assert.strictEqual(dateOnly.valid, true);
    assert.strictEqual(dateOnly.value, '2026-12-01T00:00:00+05:30');

    const badCalendar = parseOptionalColomboPaymentDate('2026-02-30T10:00');
    assert.strictEqual(badCalendar.valid, false);

    const futureDate = parseOptionalColomboPaymentDate('2099-01-01T00:00');
    assert.strictEqual(futureDate.valid, false);

    const nonString = parseOptionalColomboPaymentDate(12345);
    assert.strictEqual(nonString.valid, false);
  });

  it('enforces max lengths on referenceNumber and notes', () => {
    const tooLong = validateRecordPaymentInput({
      projectId: 1,
      amount: '10.00',
      paymentType: 'FINAL',
      paymentMethod: 'CASH',
      referenceNumber: 'R'.repeat(MAX_REFERENCE_NUMBER_LEN + 1),
      notes: 'N'.repeat(MAX_NOTES_LEN + 1),
      idempotencyKey: VALID_UUID_V4,
    });

    assert.strictEqual(tooLong.valid, false);
    assert.ok(tooLong.fieldErrors.referenceNumber);
    assert.ok(tooLong.fieldErrors.notes);
  });

  it('validates mandatory reversal reason and optional reversal review notes', () => {
    assert.strictEqual(validateReversalReason('').valid, false);
    assert.strictEqual(validateReversalReason('   ').valid, false);
    assert.strictEqual(validateReversalReason('R'.repeat(MAX_REASON_LEN + 1)).valid, false);
    assert.strictEqual(validateReversalReason('Duplicate entry').valid, true);

    const reqBad = validateRequestReversalInput({ projectId: 0, paymentId: -1, reason: '' });
    assert.strictEqual(reqBad.valid, false);
    assert.ok(reqBad.fieldErrors.projectId);
    assert.ok(reqBad.fieldErrors.paymentId);
    assert.ok(reqBad.fieldErrors.reason);

    const reqOk = validateRequestReversalInput({
      projectId: 3,
      paymentId: 9,
      reason: '  Wrong amount entered  ',
    });
    assert.strictEqual(reqOk.valid, true);
    assert.strictEqual(reqOk.value.reason, 'Wrong amount entered');

    assert.strictEqual(validateReversalReviewNotes(undefined).valid, true);
    assert.strictEqual(validateReversalReviewNotes('   ').value, null);
    assert.strictEqual(validateReversalReviewNotes('N'.repeat(MAX_NOTES_LEN + 1)).valid, false);

    const revOk = validateReviewReversalInput({ reviewNotes: '  Approved by owner  ' });
    assert.strictEqual(revOk.valid, true);
    assert.strictEqual(revOk.value.reviewNotes, 'Approved by owner');
  });
});
