'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const viewsRoot = path.resolve(__dirname, '../../views');

describe('Finance Batch 5 EJS Views', () => {
  it('payments/index.ejs renders pre-invoice projects, all 4 methods, UUID v4 idempotency key, no evidence upload, and escapes XSS', async () => {
    const html = await ejs.renderFile(path.join(viewsRoot, 'payments/index.ejs'), {
      user: { userId: 3, fullName: 'Accounts User', role: 'ACCOUNTS' },
      csrfToken: 'csrf_token_test',
      idempotencyKey: '11111111-2222-4333-8444-555555555555',
      paymentError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: null,
      eligibleProjects: [
        {
          projectId: 10,
          projectCode: 'PRJ-010',
          projectName: '<script>alert(1)</script>',
          customerName: 'Acme Ltd',
          quotationTotal: '100000.00',
          requiredAdvanceAmount: '30000.00',
          effectiveAdvanceAmount: '10000.00',
          remainingEligibleAmount: '90000.00',
          hasInvoice: false,
          invoiceNumber: null,
          currencyCode: 'USD',
        },
      ],
      data: {
        payments: [
          {
            paymentId: 1,
            paymentNumber: 'SBL-PAY-0001',
            projectCode: 'PRJ-010',
            projectName: 'Main Sign',
            customerName: 'Acme Ltd',
            paymentType: 'ADVANCE',
            amount: '10000.00',
            currencyCode: 'USD',
            paymentMethod: 'CHEQUE',
            paymentDate: '2026-12-17T08:00:00Z',
            reversalStatus: 'PENDING',
          },
        ],
        filters: { search: '', paymentType: '' },
        pagination: { page: 1, pageSize: 15, totalCount: 1, totalPages: 1 },
      },
    });

    assert.ok(html.includes('11111111-2222-4333-8444-555555555555'));
    assert.ok(html.includes('[Pre-Invoice]'));
    assert.ok(html.includes('CASH'));
    assert.ok(html.includes('BANK_TRANSFER'));
    assert.ok(html.includes('CHEQUE'));
    assert.ok(html.includes('OTHER'));
    assert.ok(html.includes('REVERSAL PENDING'));
    assert.ok(!html.includes('evidenceUpload'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('payments/detail.ejs shows OWNER review controls only to OWNER and hides them from ACCOUNTS', async () => {
    const payment = {
      paymentId: 1,
      paymentNumber: 'SBL-PAY-0001',
      projectId: 10,
      projectCode: 'PRJ-010',
      projectName: 'Main Sign',
      projectStatus: 'ACTIVE',
      customerName: 'Acme Ltd',
      paymentType: 'ADVANCE',
      amount: '10000.00',
      currencyCode: 'LKR',
      paymentMethod: 'BANK_TRANSFER',
      paymentDate: '2026-12-17T08:00:00Z',
      receivedBy: 3,
      receivedByName: 'Accounts User',
      canRequestReversal: false,
      pendingReversal: {
        reversalId: 7,
        reason: 'Duplicate entry',
        requestedBy: 3,
        requestedByName: 'Accounts User',
        requestedAt: '2026-12-17T09:00:00Z',
      },
      reversals: [
        {
          reversalId: 7,
          reversalStatus: 'PENDING',
          reason: 'Duplicate entry',
          requestedBy: 3,
          requestedByName: 'Accounts User',
          requestedAt: '2026-12-17T09:00:00Z',
          reviewedBy: null,
        },
      ],
    };

    const ownerHtml = await ejs.renderFile(path.join(viewsRoot, 'payments/detail.ejs'), {
      user: { userId: 1, fullName: 'Owner', role: 'OWNER' },
      csrfToken: 'csrf',
      payment,
      reversalError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: null,
    });
    assert.ok(ownerHtml.includes('/payments/1/reversal/approve'));
    assert.ok(ownerHtml.includes('/payments/1/reversal/reject'));

    const accountsHtml = await ejs.renderFile(path.join(viewsRoot, 'payments/detail.ejs'), {
      user: { userId: 3, fullName: 'Accounts', role: 'ACCOUNTS' },
      csrfToken: 'csrf',
      payment,
      reversalError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: null,
    });
    assert.ok(!accountsHtml.includes('/payments/1/reversal/approve'));
    assert.ok(accountsHtml.includes('Only the Owner can approve or reject'));
  });

  it('invoices/index.ejs and invoices/detail.ejs show eligibility reasons, actual currency, and read-only invoice', async () => {
    const indexHtml = await ejs.renderFile(path.join(viewsRoot, 'invoices/index.ejs'), {
      user: { userId: 3, fullName: 'Accounts', role: 'ACCOUNTS' },
      csrfToken: 'csrf',
      invoiceError: null,
      formValues: {},
      flashMessage: null,
      candidates: [
        {
          projectId: 11,
          projectCode: 'PRJ-011',
          projectName: 'Blocked Project',
          customerName: 'Cust A',
          stageOrder: 7,
          stageName: 'Installation',
          quotationNumber: 'QT-11',
          quotationTotal: '5000.00',
          currencyCode: 'USD',
          eligible: false,
          blockingReasons: ['1 completed installation(s) await OWNER verification.'],
        },
        {
          projectId: 12,
          projectCode: 'PRJ-012',
          projectName: 'Ready Project',
          customerName: 'Cust B',
          stageOrder: 7,
          stageName: 'Installation',
          quotationNumber: 'QT-12',
          quotationTotal: '8000.00',
          currencyCode: 'USD',
          eligible: true,
          blockingReasons: [],
        },
      ],
      data: {
        invoices: [],
        filters: { search: '' },
        pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
      },
    });
    assert.ok(indexHtml.includes('await OWNER verification'));
    assert.ok(indexHtml.includes('Issue Final Invoice'));

    const detailHtml = await ejs.renderFile(path.join(viewsRoot, 'invoices/detail.ejs'), {
      user: { userId: 3, fullName: 'Accounts', role: 'ACCOUNTS' },
      csrfToken: 'csrf',
      flashMessage: null,
      invoice: {
        invoiceId: 90,
        projectId: 12,
        projectCode: 'PRJ-012',
        projectName: 'Ready Project',
        projectStatus: 'ACTIVE',
        customerName: 'Cust B',
        quotationId: 22,
        quotationNumber: 'QT-12',
        invoiceNumber: 'SBL-INV-0090',
        invoiceDate: '2026-12-17',
        invoiceStatus: 'ISSUED',
        currencyCode: 'USD',
        subtotal: '8000.00',
        taxEnabled: true,
        taxName: 'VAT',
        taxRate: 18,
        taxAmount: '1440.00',
        totalAmount: '9440.00',
        advancePaid: '3000.00',
        balanceAmount: '6440.00',
        issuedBy: 3,
        issuedByName: 'Accounts',
        payments: [],
      },
    });
    assert.ok(detailHtml.includes('USD 9,440.00'));
    assert.ok(detailHtml.includes('READ-ONLY'));
    assert.ok(!detailHtml.includes('Delete Invoice'));
  });

  it('production-approvals/index.ejs displays 30% required, effective advance, shortfall, and non-waiver notice', async () => {
    const html = await ejs.renderFile(path.join(viewsRoot, 'production-approvals/index.ejs'), {
      user: { userId: 1, fullName: 'Owner', role: 'OWNER' },
      csrfToken: 'csrf',
      flashMessage: null,
      approvalError: null,
      fieldErrors: {},
      formValues: {},
      errorProjectId: null,
      candidates: [
        {
          projectId: 10,
          projectCode: 'PRJ-010',
          projectName: 'Pylon Sign',
          customerName: 'Acme',
          stageOrder: 5,
          stageName: 'Production',
          quotationNumber: 'QT-10',
          quotationTotal: '100000.00',
          requiredAdvanceAmount: '30000.00',
          effectiveAdvanceAmount: '10000.00',
          shortfallAmount: '20000.00',
          currencyCode: 'LKR',
          meetsAdvanceThreshold: false,
          hasApproval: false,
          canApprove: true,
          approval: null,
        },
      ],
    });
    assert.ok(html.includes('30,000.00'));
    assert.ok(html.includes('20,000.00'));
    assert.ok(html.includes('never records a payment and never waives the outstanding balance'));
    assert.ok(html.includes('/projects/10/production-approval'));
  });

  it('project-shell-start.ejs hides finance links from PROJECT_MANAGER', async () => {
    const pmHtml = await ejs.renderFile(path.join(viewsRoot, 'partials/project-shell-start.ejs'), {
      user: { userId: 2, fullName: 'PM', role: 'PROJECT_MANAGER' },
      csrfToken: 'csrf',
      activePath: 'projects',
    });
    assert.ok(!pmHtml.includes('/payments'));
    assert.ok(!pmHtml.includes('/invoices'));
    assert.ok(!pmHtml.includes('/production-approvals'));
  });
});
