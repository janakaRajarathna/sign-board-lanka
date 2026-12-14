'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const viewsDir = path.resolve(__dirname, '../../views');

describe('Quotation EJS Views', () => {
  it('renders quotations/index.ejs for ACCOUNTS with eligible budgets and escapes XSS', async () => {
    const html = await ejs.renderFile(path.join(viewsDir, 'quotations/index.ejs'), {
      user: { userId: 3, fullName: 'Accounts', role: 'ACCOUNTS' },
      csrfToken: 'a'.repeat(64),
      data: {
        quotations: [{
          quotationId: 1,
          quotationNumber: null,
          projectCode: 'PRJ-002',
          projectName: '<script>alert(1)</script>',
          customerName: 'Acme',
          budgetVersionNumber: 1,
          versionNumber: 1,
          quotationDate: '2026-05-01',
          quotationStatus: 'ACCEPTED',
          currencyCode: 'LKR',
          totalAmount: 150000,
        }],
        pagination: { page: 1, pageSize: 10, totalCount: 1, totalPages: 1 },
        filters: { search: '', status: '' },
      },
      eligibleBudgets: [{ budgetId: 2, projectId: 3, budgetVersionNumber: 1, projectCode: 'PRJ-003', projectName: 'Mall Sign', customerName: 'Beta' }],
      quotationError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: null,
    });

    assert.ok(html.includes('Quotation Management'));
    assert.ok(html.includes('Legacy #1'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('renders quotations/detail.ejs with OWNER approval controls only for OWNER when PENDING', async () => {
    const baseQuotation = {
      quotationId: 10,
      quotationNumber: 'SBL-QUO-0001',
      projectCode: 'PRJ-003',
      projectName: 'Mall Sign',
      customerName: 'Beta',
      budgetVersionNumber: 1,
      budgetApprovalStatus: 'APPROVED',
      versionNumber: 1,
      quotationDate: '2026-05-01',
      validUntil: '2026-05-31',
      quotationStatus: 'PENDING',
      currencyCode: 'LKR',
      taxEnabled: true,
      taxName: 'VAT',
      taxRate: 18,
      subtotal: 1000,
      taxAmount: 180,
      totalAmount: 1180,
      items: [{ quotationItemId: 1, itemName: 'Sign', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
      history: [],
    };

    const ownerHtml = await ejs.renderFile(path.join(viewsDir, 'quotations/detail.ejs'), {
      user: { userId: 1, fullName: 'Owner', role: 'OWNER' },
      csrfToken: 'b'.repeat(64),
      quotation: baseQuotation,
      quotationError: null,
      fieldErrors: {},
      formValues: {},
      editingItemId: null,
      flashMessage: null,
    });
    assert.ok(ownerHtml.includes('Approve Quotation'));
    assert.ok(ownerHtml.includes('Request Revision'));

    const accHtml = await ejs.renderFile(path.join(viewsDir, 'quotations/detail.ejs'), {
      user: { userId: 3, fullName: 'Accounts', role: 'ACCOUNTS' },
      csrfToken: 'b'.repeat(64),
      quotation: baseQuotation,
      quotationError: null,
      fieldErrors: {},
      formValues: {},
      editingItemId: null,
      flashMessage: null,
    });
    assert.ok(!accHtml.includes('Approve Quotation'));
    assert.ok(!accHtml.includes('Request Revision'));
  });

  it('renders customer decision forms on SENT and decision details on ACCEPTED (including historical records)', async () => {
    const sentHtml = await ejs.renderFile(path.join(viewsDir, 'quotations/detail.ejs'), {
      user: { userId: 3, fullName: 'Accounts', role: 'ACCOUNTS' },
      csrfToken: 'c'.repeat(64),
      quotation: {
        quotationId: 10,
        quotationNumber: 'SBL-QUO-0001',
        projectCode: 'PRJ-003',
        projectName: 'Mall Sign',
        customerName: 'Beta',
        budgetVersionNumber: 1,
        budgetApprovalStatus: 'APPROVED',
        versionNumber: 1,
        quotationDate: '2026-05-01',
        quotationStatus: 'SENT',
        currencyCode: 'LKR',
        subtotal: 1000,
        taxAmount: 0,
        totalAmount: 1000,
        items: [],
        history: [],
      },
      quotationError: null,
      fieldErrors: {},
      formValues: {},
      editingItemId: null,
      flashMessage: null,
    });
    assert.ok(sentHtml.includes('name="customerDecisionSource"'));
    assert.ok(sentHtml.includes('name="customerDecisionReceivedAt"'));
    assert.ok(sentHtml.includes('name="customerRejectionReason"'));

    const historicalHtml = await ejs.renderFile(path.join(viewsDir, 'quotations/detail.ejs'), {
      user: { userId: 1, fullName: 'Owner', role: 'OWNER' },
      csrfToken: 'c'.repeat(64),
      quotation: {
        quotationId: 1,
        quotationNumber: null,
        projectCode: 'PRJ-002',
        projectName: 'Legacy',
        customerName: 'Acme',
        budgetVersionNumber: 1,
        budgetApprovalStatus: 'APPROVED',
        versionNumber: 1,
        quotationDate: '2026-01-01',
        quotationStatus: 'ACCEPTED',
        acceptedAt: '2026-01-02T10:00:00Z',
        currencyCode: 'LKR',
        subtotal: 1000,
        taxAmount: 0,
        totalAmount: 1000,
        items: [],
        history: [],
      },
      quotationError: null,
      fieldErrors: {},
      formValues: {},
      editingItemId: null,
      flashMessage: null,
    });
    assert.ok(historicalHtml.includes('Customer Decision Details'));
    assert.ok(historicalHtml.includes('Historical customer decision recorded prior to decision metadata tracking'));
  });
});
