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
});
