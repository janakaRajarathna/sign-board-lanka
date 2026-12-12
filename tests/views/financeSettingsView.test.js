'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const templatePath = path.resolve(__dirname, '../../views/finance/settings.ejs');

describe('finance/settings.ejs view', () => {
  it('renders editable form with CSRF token for OWNER', async () => {
    const html = await ejs.renderFile(templatePath, {
      user: { userId: '1', fullName: 'System Owner', role: 'OWNER' },
      csrfToken: 'a'.repeat(64),
      settings: {
        settingsId: 1,
        isConfigured: false,
        taxEnabled: false,
        taxName: null,
        taxRate: null,
        taxEffectiveFrom: null,
        currencyCode: 'LKR',
        dateFormat: 'DD/MM/YYYY',
        paymentTerms: null,
        paymentMethods: ['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER'],
      },
      history: { items: [], pagination: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 } },
      allowedDateFormats: ['DD/MM/YYYY', 'YYYY-MM-DD', 'MM/DD/YYYY'],
      allowedPaymentMethods: ['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER'],
      isReadOnly: false,
      financeError: null,
      fieldErrors: {},
      formValues: null,
      flashMessage: null,
    });

    assert.ok(html.includes('action="/finance/settings"'));
    assert.ok(html.includes('Save Finance Settings'));
    assert.ok(html.includes('name="_csrf"'));
    assert.ok(html.includes('Finance Settings have not been saved yet'));
  });

  it('renders read-only summary without edit form for ACCOUNTS', async () => {
    const html = await ejs.renderFile(templatePath, {
      user: { userId: '3', fullName: 'Accounts Officer', role: 'ACCOUNTS' },
      csrfToken: 'b'.repeat(64),
      settings: {
        settingsId: 1,
        isConfigured: true,
        taxEnabled: true,
        taxName: 'VAT',
        taxRate: 18,
        taxEffectiveFrom: '2026-04-01',
        currencyCode: 'LKR',
        dateFormat: 'DD/MM/YYYY',
        paymentTerms: '30% advance',
        paymentMethods: ['CASH', 'BANK_TRANSFER'],
        updatedByName: 'System Owner',
        updatedAt: '2026-12-09T09:00:00Z',
      },
      history: {
        items: [
          {
            historyId: 1,
            taxEnabled: true,
            taxName: 'VAT',
            taxRate: 18,
            taxEffectiveFrom: '2026-04-01',
            currencyCode: 'LKR',
            dateFormat: 'DD/MM/YYYY',
            paymentMethods: ['CASH', 'BANK_TRANSFER'],
            changedBy: 1,
            changedByName: 'System Owner',
            changedAt: '2026-12-09T09:00:00Z',
          },
        ],
        pagination: { page: 1, pageSize: 10, totalCount: 1, totalPages: 1 },
      },
      allowedDateFormats: ['DD/MM/YYYY', 'YYYY-MM-DD', 'MM/DD/YYYY'],
      allowedPaymentMethods: ['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER'],
      isReadOnly: true,
      financeError: null,
      fieldErrors: {},
      formValues: null,
      flashMessage: null,
    });

    assert.ok(html.includes('Read-Only (Owner Managed)'));
    assert.ok(!html.includes('action="/finance/settings"'));
    assert.ok(html.includes('VAT'));
    assert.ok(html.includes('Settings Change History'));
  });

  it('renders historyError alert and taxEnabled field error cleanly', async () => {
    const html = await ejs.renderFile(templatePath, {
      user: { userId: '1', fullName: 'System Owner', role: 'OWNER' },
      csrfToken: 'c'.repeat(64),
      settings: {
        settingsId: 1,
        isConfigured: true,
        taxEnabled: false,
        currencyCode: 'LKR',
        dateFormat: 'DD/MM/YYYY',
        paymentMethods: ['CASH'],
      },
      history: { items: [], pagination: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 } },
      historyError: 'Settings change history is currently unavailable. Please try again later.',
      allowedDateFormats: ['DD/MM/YYYY', 'YYYY-MM-DD', 'MM/DD/YYYY'],
      allowedPaymentMethods: ['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER'],
      isReadOnly: false,
      financeError: 'Please fix the validation errors in Finance Settings.',
      fieldErrors: { taxEnabled: 'Tax enabled must be a valid boolean value (true/false, 1/0, on/off, yes/no).' },
      formValues: null,
      flashMessage: null,
    });

    assert.ok(html.includes('Settings change history is currently unavailable.'));
    assert.ok(!html.includes('No Finance Settings history snapshots recorded yet.'));
    assert.ok(html.includes('Tax enabled must be a valid boolean value'));
  });
});
