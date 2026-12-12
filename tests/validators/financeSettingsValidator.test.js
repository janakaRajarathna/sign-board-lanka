'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { validateFinanceSettings } = require('../../src/validators/financeSettingsValidator');

describe('financeSettingsValidator', () => {
  it('accepts valid settings when tax is disabled', () => {
    const res = validateFinanceSettings({
      taxEnabled: false,
      currencyCode: 'lkr',
      dateFormat: 'DD/MM/YYYY',
      paymentTerms: '30% advance, 70% on completion',
      paymentMethods: ['CASH', 'BANK_TRANSFER'],
      reason: 'Initial setup',
    });

    assert.strictEqual(res.valid, true);
    assert.deepStrictEqual(res.fieldErrors, {});
    assert.strictEqual(res.value.taxEnabled, false);
    assert.strictEqual(res.value.taxName, null);
    assert.strictEqual(res.value.taxRate, null);
    assert.strictEqual(res.value.taxEffectiveFrom, null);
    assert.strictEqual(res.value.currencyCode, 'LKR');
    assert.deepStrictEqual(res.value.paymentMethods, ['CASH', 'BANK_TRANSFER']);
    assert.strictEqual(res.value.reason, 'Initial setup');
  });

  it('treats missing taxEnabled checkbox field as false and accepts valid false variants', () => {
    const missingRes = validateFinanceSettings({
      currencyCode: 'LKR',
      dateFormat: 'DD/MM/YYYY',
      paymentMethods: ['CASH'],
    });
    assert.strictEqual(missingRes.valid, true);
    assert.strictEqual(missingRes.value.taxEnabled, false);

    for (const val of [false, 'false', '0', 'off', 'no', ' FALSE ', 0]) {
      const res = validateFinanceSettings({
        taxEnabled: val,
        currencyCode: 'LKR',
        dateFormat: 'DD/MM/YYYY',
        paymentMethods: ['CASH'],
      });
      assert.strictEqual(res.valid, true, `Expected ${String(val)} to be valid false`);
      assert.strictEqual(res.value.taxEnabled, false);
    }
  });

  it('rejects unknown boolean values for taxEnabled instead of silently coercing to false', () => {
    for (const invalidVal of ['maybe', '', '2', 2, null, ['true'], {}]) {
      const res = validateFinanceSettings({
        taxEnabled: invalidVal,
        currencyCode: 'LKR',
        dateFormat: 'DD/MM/YYYY',
        paymentMethods: ['CASH'],
      });
      assert.strictEqual(res.valid, false, `Expected ${JSON.stringify(invalidVal)} to fail`);
      assert.ok(res.fieldErrors.taxEnabled);
    }
  });

  it('accepts valid settings when tax is enabled with 4-decimal precision and boundary rates 0 and 100', () => {
    const res = validateFinanceSettings({
      taxEnabled: 'true',
      taxName: 'VAT',
      taxRate: '18.1250',
      taxEffectiveFrom: '2026-04-01',
      currencyCode: 'USD',
      dateFormat: 'YYYY-MM-DD',
      paymentMethods: 'CHEQUE',
    });

    assert.strictEqual(res.valid, true);
    assert.strictEqual(res.value.taxEnabled, true);
    assert.strictEqual(res.value.taxName, 'VAT');
    assert.strictEqual(res.value.taxRate, 18.125);
    assert.strictEqual(res.value.taxEffectiveFrom, '2026-04-01');
    assert.deepStrictEqual(res.value.paymentMethods, ['CHEQUE']);

    for (const boundaryRate of ['0', 0, '100', 100, '100.0000']) {
      const bRes = validateFinanceSettings({
        taxEnabled: true,
        taxName: 'VAT',
        taxRate: boundaryRate,
        taxEffectiveFrom: '2026-04-01',
        currencyCode: 'LKR',
        dateFormat: 'DD/MM/YYYY',
        paymentMethods: ['CASH'],
      });
      assert.strictEqual(bRes.valid, true, `Expected boundary rate ${boundaryRate} to be valid`);
    }
  });

  it('requires taxName, taxRate, and taxEffectiveFrom when taxEnabled is true', () => {
    const res = validateFinanceSettings({
      taxEnabled: 'on',
      taxName: '   ',
      taxRate: '',
      taxEffectiveFrom: '',
      currencyCode: 'LKR',
      dateFormat: 'DD/MM/YYYY',
      paymentMethods: ['CASH'],
    });

    assert.strictEqual(res.valid, false);
    assert.ok(res.fieldErrors.taxName);
    assert.ok(res.fieldErrors.taxRate);
    assert.ok(res.fieldErrors.taxEffectiveFrom);
  });

  it('validates genuine ISO 4217 currency codes and normalizes valid codes', () => {
    const normalizedRes = validateFinanceSettings({
      taxEnabled: false,
      currencyCode: '  eur ',
      dateFormat: 'DD/MM/YYYY',
      paymentMethods: ['CASH'],
    });
    assert.strictEqual(normalizedRes.valid, true);
    assert.strictEqual(normalizedRes.value.currencyCode, 'EUR');

    for (const fakeCode of ['ZZZ', 'FOO', 'XYZ', 'AAA', 'LK']) {
      const badRes = validateFinanceSettings({
        taxEnabled: false,
        currencyCode: fakeCode,
        dateFormat: 'DD/MM/YYYY',
        paymentMethods: ['CASH'],
      });
      assert.strictEqual(badRes.valid, false, `Expected ${fakeCode} to be rejected`);
      assert.ok(badRes.fieldErrors.currencyCode);
    }
  });

  it('deduplicates duplicate payment methods and rejects empty or unknown methods', () => {
    const dupRes = validateFinanceSettings({
      taxEnabled: false,
      currencyCode: 'LKR',
      dateFormat: 'DD/MM/YYYY',
      paymentMethods: ['CASH', 'cash', 'BANK_TRANSFER', 'CASH'],
    });
    assert.strictEqual(dupRes.valid, true);
    assert.deepStrictEqual(dupRes.value.paymentMethods, ['CASH', 'BANK_TRANSFER']);

    const emptyRes = validateFinanceSettings({
      taxEnabled: false,
      currencyCode: 'LKR',
      dateFormat: 'MM/DD/YYYY',
      paymentMethods: [],
    });
    assert.strictEqual(emptyRes.valid, false);
    assert.ok(emptyRes.fieldErrors.paymentMethods);
  });

  it('rejects out-of-range taxRate, excessive precision, invalid date formats, and invalid calendar dates', () => {
    for (const badRate of ['-0.0001', '100.0001', '15.12345', 'abc']) {
      const res = validateFinanceSettings({
        taxEnabled: true,
        taxName: 'VAT',
        taxRate: badRate,
        taxEffectiveFrom: '2026-01-01',
        currencyCode: 'LKR',
        dateFormat: 'DD/MM/YYYY',
        paymentMethods: ['CASH'],
      });
      assert.strictEqual(res.valid, false, `Expected taxRate ${badRate} to fail`);
      assert.ok(res.fieldErrors.taxRate);
    }

    for (const badDate of ['01-04-2026', '2026/04/01', '2026-02-29', '2026-04-31', '2026-13-01']) {
      const res = validateFinanceSettings({
        taxEnabled: true,
        taxName: 'VAT',
        taxRate: '18',
        taxEffectiveFrom: badDate,
        currencyCode: 'LKR',
        dateFormat: 'DD/MM/YYYY',
        paymentMethods: ['CASH'],
      });
      assert.strictEqual(res.valid, false, `Expected date ${badDate} to fail`);
      assert.ok(res.fieldErrors.taxEffectiveFrom);
    }
  });

  it('enforces maximum allowed text lengths for taxName, paymentTerms, and reason', () => {
    const maxOk = validateFinanceSettings({
      taxEnabled: true,
      taxName: 'A'.repeat(50),
      taxRate: '18',
      taxEffectiveFrom: '2026-04-01',
      currencyCode: 'LKR',
      dateFormat: 'DD/MM/YYYY',
      paymentTerms: 'B'.repeat(2000),
      paymentMethods: ['CASH'],
      reason: 'C'.repeat(500),
    });
    assert.strictEqual(maxOk.valid, true);

    const tooLong = validateFinanceSettings({
      taxEnabled: true,
      taxName: 'A'.repeat(51),
      taxRate: '18',
      taxEffectiveFrom: '2026-04-01',
      currencyCode: 'LKR',
      dateFormat: 'DD/MM/YYYY',
      paymentTerms: 'B'.repeat(2001),
      paymentMethods: ['CASH'],
      reason: 'C'.repeat(501),
    });
    assert.strictEqual(tooLong.valid, false);
    assert.ok(tooLong.fieldErrors.taxName);
    assert.ok(tooLong.fieldErrors.paymentTerms);
    assert.ok(tooLong.fieldErrors.reason);
  });
});
