'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  parseScaledDecimal,
  parseTaxRateScaled4,
  formatScaledDecimal,
  computeLineTotalScaled,
  computeTaxAmountScaled,
  validateCreateQuotationInput,
  validateQuotationItemInput,
  validateRevisionReason,
  validateCustomerRejectionReason,
  validateCustomerDecisionInput,
} = require('../../src/validators/quotationValidator');

describe('quotationValidator', () => {
  it('computes BigInt half-up line total and tax rounding matching PostgreSQL ROUND(..., 2)', () => {
    // 1.25 * 10.55 = 13.1875 -> 13.19
    const line1 = computeLineTotalScaled(parseScaledDecimal('1.25'), parseScaledDecimal('10.55'));
    assert.strictEqual(formatScaledDecimal(line1), '13.19');

    // Half-up exact .005 boundary: 0.10 * 0.05 = 0.005 -> 0.01
    const line2 = computeLineTotalScaled(parseScaledDecimal('0.10'), parseScaledDecimal('0.05'));
    assert.strictEqual(formatScaledDecimal(line2), '0.01');

    // Tax: 100.05 * 18.125% = 18.1340625 -> 18.13; 100.00 * 18.005% = 18.005 -> 18.01
    const tax1 = computeTaxAmountScaled(parseScaledDecimal('100.05'), parseTaxRateScaled4('18.125'));
    assert.strictEqual(formatScaledDecimal(tax1), '18.13');

    const tax2 = computeTaxAmountScaled(parseScaledDecimal('100.00'), parseTaxRateScaled4('18.005'));
    assert.strictEqual(formatScaledDecimal(tax2), '18.01');

    // Minimal non-zero 0.0001% rate on 10000.00 = 0.01
    const tax3 = computeTaxAmountScaled(parseScaledDecimal('10000.00'), parseTaxRateScaled4('0.0001'));
    assert.strictEqual(formatScaledDecimal(tax3), '0.01');
  });

  it('validates quotation creation dates and rejects validUntil before quotationDate', () => {
    const bad = validateCreateQuotationInput({
      projectId: 2,
      budgetId: 1,
      quotationDate: '2026-06-10',
      validUntil: '2026-06-09',
    });
    assert.strictEqual(bad.valid, false);
    assert.ok(bad.fieldErrors.validUntil);

    const ok = validateCreateQuotationInput({
      projectId: 2,
      budgetId: 1,
      quotationDate: '2026-06-10',
      validUntil: '2026-06-30',
      quotationNotes: 'Valid 20 days',
    });
    assert.strictEqual(ok.valid, true);
    assert.strictEqual(ok.value.validUntil, '2026-06-30');
  });

  it('validates item inputs and allows unitPrice 0.00 for imported placeholders', () => {
    const imported = validateQuotationItemInput({
      itemName: 'LED Channel Letters',
      quantity: '2',
      unitPrice: '0',
    });
    assert.strictEqual(imported.valid, true);
    assert.strictEqual(imported.value.unitPrice, '0.00');
    assert.strictEqual(imported.value.totalPrice, '0.00');

    const badQty = validateQuotationItemInput({
      itemName: 'LED Channel Letters',
      quantity: '0',
      unitPrice: '100',
    });
    assert.strictEqual(badQty.valid, false);
    assert.ok(badQty.fieldErrors.quantity);
  });

  it('requires mandatory revisionReason for OWNER but allows optional customerRejectionReason', () => {
    assert.strictEqual(validateRevisionReason('').valid, false);
    assert.strictEqual(validateRevisionReason('   ').valid, false);
    assert.strictEqual(validateRevisionReason('Adjust margin').valid, true);

    const optEmpty = validateCustomerRejectionReason('');
    assert.strictEqual(optEmpty.valid, true);
    assert.strictEqual(optEmpty.value, null);

    const optText = validateCustomerRejectionReason('Customer chose competitor');
    assert.strictEqual(optText.valid, true);
    assert.strictEqual(optText.value, 'Customer chose competitor');
  });

  it('validates customer decision sources, Colombo datetime-local, notes, and mandatory rejection reason', () => {
    for (const src of ['EMAIL', 'PHONE', 'IN_PERSON', 'OTHER']) {
      const ok = validateCustomerDecisionInput({
        customerDecisionSource: src,
        customerDecisionReceivedAt: '2026-12-10T14:30',
        customerDecisionNotes: 'Confirmed via ' + src,
      });
      assert.strictEqual(ok.valid, true);
      assert.strictEqual(ok.value.customerDecisionSource, src);
      assert.strictEqual(ok.value.customerDecisionReceivedAt, '2026-12-10T14:30:00+05:30');
    }

    const badSource = validateCustomerDecisionInput({
      customerDecisionSource: 'FAX',
      customerDecisionReceivedAt: '2026-12-10T14:30',
    });
    assert.strictEqual(badSource.valid, false);
    assert.ok(badSource.fieldErrors.customerDecisionSource);

    const missingSource = validateCustomerDecisionInput({
      customerDecisionReceivedAt: '2026-12-10T14:30',
    });
    assert.strictEqual(missingSource.valid, false);
    assert.ok(missingSource.fieldErrors.customerDecisionSource);

    const missingDt = validateCustomerDecisionInput({ customerDecisionSource: 'EMAIL' });
    assert.strictEqual(missingDt.valid, false);
    assert.ok(missingDt.fieldErrors.customerDecisionReceivedAt);

    const badFormat = validateCustomerDecisionInput({
      customerDecisionSource: 'EMAIL',
      customerDecisionReceivedAt: '2026/12/10 14:30',
    });
    assert.strictEqual(badFormat.valid, false);
    assert.ok(badFormat.fieldErrors.customerDecisionReceivedAt);

    const badCalendar = validateCustomerDecisionInput({
      customerDecisionSource: 'EMAIL',
      customerDecisionReceivedAt: '2026-02-30T10:00',
    });
    assert.strictEqual(badCalendar.valid, false);
    assert.ok(badCalendar.fieldErrors.customerDecisionReceivedAt);

    const futureDt = validateCustomerDecisionInput({
      customerDecisionSource: 'EMAIL',
      customerDecisionReceivedAt: '2099-01-01T10:00',
    });
    assert.strictEqual(futureDt.valid, false);
    assert.ok(futureDt.fieldErrors.customerDecisionReceivedAt);

    const longNotes = validateCustomerDecisionInput({
      customerDecisionSource: 'PHONE',
      customerDecisionReceivedAt: '2026-12-10T09:15',
      customerDecisionNotes: 'x'.repeat(2001),
    });
    assert.strictEqual(longNotes.valid, false);
    assert.ok(longNotes.fieldErrors.customerDecisionNotes);

    const missingReason = validateCustomerDecisionInput({
      customerDecisionSource: 'PHONE',
      customerDecisionReceivedAt: '2026-12-10T09:15',
      requireRejectionReason: true,
    });
    assert.strictEqual(missingReason.valid, false);
    assert.ok(missingReason.fieldErrors.customerRejectionReason);

    const blankReason = validateCustomerDecisionInput({
      customerDecisionSource: 'PHONE',
      customerDecisionReceivedAt: '2026-12-10T09:15',
      customerRejectionReason: '   ',
      requireRejectionReason: true,
    });
    assert.strictEqual(blankReason.valid, false);
    assert.ok(blankReason.fieldErrors.customerRejectionReason);

    const longReason = validateCustomerDecisionInput({
      customerDecisionSource: 'PHONE',
      customerDecisionReceivedAt: '2026-12-10T09:15',
      customerRejectionReason: 'r'.repeat(2001),
      requireRejectionReason: true,
    });
    assert.strictEqual(longReason.valid, false);
    assert.ok(longReason.fieldErrors.customerRejectionReason);
  });
});
