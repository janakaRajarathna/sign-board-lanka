'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const ejs = require('ejs');

const budgetsIndexPath = path.resolve(__dirname, '../../views/budgets/index.ejs');
const budgetsDetailPath = path.resolve(__dirname, '../../views/budgets/detail.ejs');
const accountsDashboardPath = path.resolve(__dirname, '../../views/dashboards/accounts.ejs');
const ownerDashboardPath = path.resolve(__dirname, '../../views/dashboards/owner.ejs');

describe('Budgets EJS Views', () => {
  it('renders budgets/index.ejs with budget rows, totals, and XSS escaping', () => {
    const tpl = fs.readFileSync(budgetsIndexPath, 'utf8');
    const html = ejs.render(
      tpl,
      {
        user: { userId: 3, fullName: 'Accounts User', role: 'ACCOUNTS' },
        csrfToken: 'a'.repeat(64),
        data: {
          budgets: [
            {
              budgetId: 10,
              versionNumber: 2,
              approvalStatus: 'PENDING',
              projectCode: 'SBL-2026-0005',
              projectName: '<script>alert(1)</script>',
              customerName: 'Dialog Axiata PLC',
              stageOrder: 4,
              stageName: 'BUDGET_AND_QUOTATION',
              preparedByName: 'Nimali',
              itemCount: 3,
              totalCost: 145000.5,
              createdAt: '2026-11-20T08:00:00Z',
            },
          ],
          pagination: { page: 1, pageSize: 10, totalCount: 1, totalPages: 1 },
          filters: { search: '', status: '' },
        },
      },
      { filename: budgetsIndexPath }
    );

    assert.ok(html.includes('Budget Management'));
    assert.ok(html.includes('BDG-10'));
    assert.ok(html.includes('SBL-2026-0005'));
    assert.ok(html.includes('LKR 145,000.50'));
    assert.ok(html.includes('/budgets/10'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('renders budgets/index.ejs empty state when no budgets match', () => {
    const tpl = fs.readFileSync(budgetsIndexPath, 'utf8');
    const html = ejs.render(
      tpl,
      {
        user: { userId: 1, fullName: 'Owner User', role: 'OWNER' },
        csrfToken: 'b'.repeat(64),
        data: {
          budgets: [],
          pagination: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 },
          filters: { search: 'MISSING', status: '' },
        },
      },
      { filename: budgetsIndexPath }
    );

    assert.ok(html.includes('No matching budgets found'));
  });

  it('renders budgets/detail.ejs with budget summary, line items, and empty items fallback', () => {
    const tpl = fs.readFileSync(budgetsDetailPath, 'utf8');
    const html = ejs.render(
      tpl,
      {
        user: { userId: 1, fullName: 'Owner User', role: 'OWNER' },
        csrfToken: 'c'.repeat(64),
        budget: {
          budgetId: 12,
          versionNumber: 1,
          approvalStatus: 'APPROVED',
          budgetNotes: 'Steel frame included',
          createdAt: '2026-11-18T10:00:00Z',
          approvedAt: '2026-11-19T12:00:00Z',
          preparedByName: 'Nimali',
          approvedByName: 'Owner User',
          itemCount: 1,
          totalCost: 50000,
          project: {
            projectId: 5,
            projectCode: 'SBL-2026-0005',
            projectName: 'Colombo Mall Sign',
            projectStatus: 'ACTIVE',
            projectAddress: 'Galle Rd',
          },
          customer: {
            customerId: 3,
            fullName: 'Dialog Axiata PLC',
            email: 'proc@dialog.lk',
            phone: '0112345678',
            address: 'Colombo 02',
          },
          stage: { stageId: 4, stageOrder: 4, stageName: 'BUDGET_AND_QUOTATION' },
          design: { designId: 8, versionNumber: 2, approvalStatus: 'APPROVED' },
          items: [
            {
              budgetItemId: 101,
              itemName: 'Acrylic Sheet',
              description: '5mm frosted',
              quantity: 4,
              unitCost: 12500,
              totalCost: 50000,
            },
          ],
        },
      },
      { filename: budgetsDetailPath }
    );

    assert.ok(html.includes('BDG-12 (v1)'));
    assert.ok(html.includes('Acrylic Sheet'));
    assert.ok(html.includes('LKR 50,000.00'));
    assert.ok(html.includes('Dialog Axiata PLC'));
  });

  it('wires /budgets sidebar links in both Accounts and Owner dashboards', () => {
    const accountsSrc = fs.readFileSync(accountsDashboardPath, 'utf8');
    const ownerSrc = fs.readFileSync(ownerDashboardPath, 'utf8');

    assert.ok(accountsSrc.includes('data-path="budget-management" href="/budgets"'));
    assert.ok(ownerSrc.includes('data-path="budgets" href="/budgets"'));
    assert.ok(ownerSrc.includes("'budgets': '/budgets'"));
  });

  it('renders Phase 2 draft controls, categories, history, and owner review UI in detail.ejs', () => {
    const draftHtml = ejs.render(
      fs.readFileSync(budgetsDetailPath, 'utf8'),
      {
        user: { userId: 3, role: 'ACCOUNTS', fullName: 'Nimali' },
        csrfToken: 'a'.repeat(64),
        categories: ['Materials', 'Labour', 'Transport', 'Installation', 'Other'],
        budget: {
          budgetId: 20,
          versionNumber: 1,
          approvalStatus: 'DRAFT',
          preparedBy: 3,
          preparedByName: 'Nimali',
          totalCost: 25000,
          itemCount: 1,
          project: { projectId: 5, projectCode: 'SBL-2026-0005', projectName: 'Mall Sign', projectStatus: 'ACTIVE' },
          customer: { customerId: 3, fullName: 'Dialog' },
          stage: { stageId: 4, stageOrder: 4, stageName: 'BUDGET_AND_QUOTATION' },
          design: { designId: 8, versionNumber: 2, approvalStatus: 'APPROVED' },
          items: [
            { budgetItemId: 1, itemName: 'Steel Frame', category: 'Materials', quantity: 1, unitCost: 25000, totalCost: 25000 },
          ],
          history: [
            { historyId: 1, actionType: 'CREATE', changedBy: 3, changedByName: 'Nimali', newValue: 'DRAFT (v1)', changedAt: new Date() },
          ],
        },
      },
      { filename: budgetsDetailPath }
    );

    assert.ok(draftHtml.includes('Add Budget Line Item'));
    assert.ok(draftHtml.includes('Submit for Approval'));
    assert.ok(draftHtml.includes('Materials'));
    assert.ok(draftHtml.includes('Budget History'));
    assert.ok(draftHtml.includes('CREATE'));

    const ownerPendingHtml = ejs.render(
      fs.readFileSync(budgetsDetailPath, 'utf8'),
      {
        user: { userId: 1, role: 'OWNER', fullName: 'Owner' },
        csrfToken: 'a'.repeat(64),
        budget: {
          budgetId: 20,
          versionNumber: 1,
          approvalStatus: 'PENDING',
          preparedBy: 3,
          preparedByName: 'Nimali',
          totalCost: 25000,
          itemCount: 1,
          project: { projectId: 5, projectCode: 'SBL-2026-0005', projectName: 'Mall Sign', projectStatus: 'ACTIVE' },
          customer: { customerId: 3, fullName: 'Dialog' },
          stage: { stageId: 4, stageOrder: 4, stageName: 'BUDGET_AND_QUOTATION' },
          design: { designId: 8, versionNumber: 2, approvalStatus: 'APPROVED' },
          items: [],
          history: [],
        },
      },
      { filename: budgetsDetailPath }
    );

    assert.ok(ownerPendingHtml.includes('Owner Review'));
    assert.ok(ownerPendingHtml.includes('Approve Budget'));
    assert.ok(ownerPendingHtml.includes('Request Revision'));
  });

  it('restores all submitted edit form values only for editingItemId and preserves other items', () => {
    const html = ejs.render(
      fs.readFileSync(budgetsDetailPath, 'utf8'),
      {
        user: { userId: 3, role: 'ACCOUNTS', fullName: 'Nimali' },
        csrfToken: 'a'.repeat(64),
        categories: ['Materials', 'Labour', 'Transport', 'Installation', 'Other'],
        budgetError: 'Please correct the highlighted budget item fields.',
        editingItemId: 101,
        fieldErrors: {
          quantity: 'Quantity must be a positive number.',
        },
        formValues: {
          itemName: 'Edited <script>alert(1)</script>',
          category: 'Transport',
          description: 'Updated delivery note',
          quantity: '0',
          unitCost: '450.25',
        },
        budget: {
          budgetId: 20,
          versionNumber: 1,
          approvalStatus: 'DRAFT',
          preparedBy: 3,
          preparedByName: 'Nimali',
          totalCost: 25000,
          itemCount: 2,
          project: { projectId: 5, projectCode: 'SBL-2026-0005', projectName: 'Mall Sign', projectStatus: 'ACTIVE' },
          customer: { customerId: 3, fullName: 'Dialog' },
          stage: { stageId: 4, stageOrder: 4, stageName: 'BUDGET_AND_QUOTATION' },
          design: { designId: 8, versionNumber: 2, approvalStatus: 'APPROVED' },
          items: [
            {
              budgetItemId: 101,
              itemName: 'Steel Frame',
              category: 'Materials',
              description: 'Original desc',
              quantity: 1,
              unitCost: 25000,
              totalCost: 25000,
            },
            {
              budgetItemId: 102,
              itemName: 'Technician Labour',
              category: 'Labour',
              description: 'Day shift',
              quantity: 2,
              unitCost: 3000,
              totalCost: 6000,
            },
          ],
          history: [],
        },
      },
      { filename: budgetsDetailPath }
    );

    assert.ok(html.includes('Please correct the highlighted budget item fields.'));
    assert.ok(html.includes('Quantity must be a positive number.'));
    assert.ok(html.includes('Edited &lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!html.includes('Edited <script>alert(1)</script>'));
    assert.ok(html.includes('<option value="Transport" selected>Transport</option>'));
    assert.ok(html.includes('value="Updated delivery note"'));
    assert.ok(html.includes('value="0"'));
    assert.ok(html.includes('value="450.25"'));
    assert.ok(html.includes('open'));
    // Other item retains original values
    assert.ok(html.includes('value="Technician Labour"'));
    assert.ok(html.includes('value="Day shift"'));
    assert.ok(html.includes('value="3000"'));
  });

  it('renders budgets/index.ejs with projectId preselected when formValues.projectId matches an eligible project', () => {
    const tpl = fs.readFileSync(budgetsIndexPath, 'utf8');
    const html = ejs.render(
      tpl,
      {
        user: { userId: 3, fullName: 'Accounts User', role: 'ACCOUNTS' },
        csrfToken: 'd'.repeat(64),
        data: {
          budgets: [],
          pagination: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 },
          filters: { search: '', status: '' },
        },
        eligibleProjects: [
          {
            projectId: 103,
            projectCode: 'SBL-2026-0103',
            projectName: 'Alpha Sign',
            designVersionNumber: 1,
            nextVersionNumber: 1,
          },
          {
            projectId: 104,
            projectCode: 'SBL-2026-0104',
            projectName: 'Keells Supermarket Pylon Signboard',
            designVersionNumber: 2,
            nextVersionNumber: 1,
          },
        ],
        formValues: { projectId: '104' },
      },
      { filename: budgetsIndexPath }
    );

    assert.ok(html.includes('<option value="104" selected>'));
    assert.ok(!html.includes('<option value="103" selected>'));
  });
});
