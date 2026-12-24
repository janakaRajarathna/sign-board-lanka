'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  formatExactDecimal,
  parseExactScaled,
  formatMoneyExact,
  formatTaxRate,
  checkInvoiceBalanceIntegrity,
} = require('../../src/utils/moneyFormat');

describe('moneyFormat (BigInt-safe exact formatting)', () => {
  it('formats arbitrarily large monetary values without floating-point drift', () => {
    assert.equal(formatExactDecimal('99999999999999.99'), '99,999,999,999,999.99');
    assert.equal(formatExactDecimal('1234.5'), '1,234.50');
    assert.equal(formatExactDecimal('0'), '0.00');
    assert.equal(formatExactDecimal('-42.1'), '-42.10');
    assert.equal(formatExactDecimal(null), null);
    assert.equal(formatExactDecimal('not-a-number'), null);
  });

  it('never fabricates LKR when currency is missing or invalid', () => {
    assert.equal(formatMoneyExact('LKR', '1500.00'), 'LKR 1,500.00');
    assert.equal(formatMoneyExact('usd', '25.5'), 'USD 25.50');
    const nullResult = formatMoneyExact(null, '1500.00');
    assert.equal(nullResult, '1,500.00 (Unspecified currency)');
    assert.ok(!nullResult.includes('LKR'));
    const invalidResult = formatMoneyExact('??', '10.00');
    assert.ok(!invalidResult.includes('LKR'));
    assert.equal(formatMoneyExact('LKR', null), '—');
  });

  it('parses scaled BigInt cents accurately', () => {
    assert.equal(parseExactScaled('100.01'), 10001n);
    assert.equal(parseExactScaled('-5.5'), -550n);
    assert.equal(parseExactScaled('999999999999.99'), 99999999999999n);
  });

  it('formats tax rates cleanly', () => {
    assert.equal(formatTaxRate('18.0000'), '18');
    assert.equal(formatTaxRate('2.5000'), '2.5');
    assert.equal(formatTaxRate('0.0000'), '0');
    assert.equal(formatTaxRate(null), null);
  });

  it('detects invoice balance integrity mismatches using BigInt math', () => {
    assert.deepEqual(
      checkInvoiceBalanceIntegrity({
        totalAmount: '100000.00',
        effectiveTotalPaid: '30000.00',
        balanceAmount: '70000.00',
      }),
      { valid: true }
    );
    const mismatch = checkInvoiceBalanceIntegrity({
      totalAmount: '100000.00',
      effectiveTotalPaid: '30000.00',
      balanceAmount: '69999.99',
    });
    assert.equal(mismatch.valid, false);
    assert.equal(mismatch.expectedBalance, '70,000.00');
  });
});
