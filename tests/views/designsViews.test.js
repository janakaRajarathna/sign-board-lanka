'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const ejs = require('ejs');

const viewsRoot = path.resolve(__dirname, '../../views');

describe('Design Management EJS Views', () => {
  it('renders designs/index.ejs for PROJECT_MANAGER with _csrf before file input and Revision Requested label', async () => {
    const html = await ejs.renderFile(path.join(viewsRoot, 'designs/index.ejs'), {
      user: { userId: 2, role: 'PROJECT_MANAGER', fullName: 'Kasun PM' },
      csrfToken: 'a'.repeat(64),
      data: {
        designs: [
          {
            designId: 10,
            projectId: 5,
            projectCode: 'PRJ-005',
            projectName: '<script>alert(1)</script>Neon Sign',
            customerName: 'Acme Corp',
            projectStatus: 'ACTIVE',
            stageOrder: 3,
            stageName: 'DESIGN',
            versionNumber: 1,
            approvalStatus: 'REJECTED',
            statusLabel: 'Revision Requested',
            originalFilename: 'v1.pdf',
            mimeType: 'application/pdf',
            fileSize: 2048,
            hasDownloadableFile: true,
            revisionReason: 'Increase logo scale',
            createdByName: 'Kasun PM',
            createdAt: '2026-12-01T10:00:00Z',
          },
        ],
        pagination: { page: 1, pageSize: 10, totalCount: 1, totalPages: 1 },
        filters: { search: '', status: '' },
      },
      pmProjects: [
        {
          projectId: 5,
          projectCode: 'PRJ-005',
          projectName: 'Neon Sign',
          customerName: 'Acme Corp',
          stageOrder: 3,
          stageName: 'DESIGN',
          latestDesignId: 10,
          latestVersionNumber: 1,
          latestApprovalStatus: 'REJECTED',
          latestStatusLabel: 'Revision Requested',
          latestRevisionReason: 'Increase logo scale',
          canSubmit: true,
          nextVersionNumber: 2,
        },
      ],
      designError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: null,
    });

    assert.ok(html.includes('Design Management'));
    assert.ok(html.includes('Revision Requested'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;Neon Sign'));

    // Ensure _csrf hidden input appears before file input in multipart form
    const csrfIdx = html.indexOf('name="_csrf"');
    const fileIdx = html.indexOf('name="designFile"');
    assert.ok(csrfIdx !== -1 && fileIdx !== -1 && csrfIdx < fileIdx);
  });

  it('renders designs/detail.ejs for OWNER with Approve and Request Revision forms', async () => {
    const html = await ejs.renderFile(path.join(viewsRoot, 'designs/detail.ejs'), {
      user: { userId: 1, role: 'OWNER', fullName: 'Owner User' },
      csrfToken: 'b'.repeat(64),
      design: {
        designId: 11,
        projectId: 5,
        projectCode: 'PRJ-005',
        projectName: 'Neon Sign',
        customerName: 'Acme Corp',
        projectStatus: 'ACTIVE',
        stageOrder: 3,
        stageName: 'DESIGN',
        versionNumber: 2,
        approvalStatus: 'PENDING',
        statusLabel: 'Pending Review',
        originalFilename: 'v2.png',
        mimeType: 'image/png',
        fileSize: 4096,
        hasDownloadableFile: true,
        designNotes: 'Updated dimensions',
        revisionReason: null,
        createdByName: 'Kasun PM',
        createdAt: '2026-12-02T10:00:00Z',
        versions: [
          {
            designId: 11,
            versionNumber: 2,
            approvalStatus: 'PENDING',
            statusLabel: 'Pending Review',
            originalFilename: 'v2.png',
            designNotes: 'Updated dimensions',
            createdByName: 'Kasun PM',
            createdAt: '2026-12-02T10:00:00Z',
          },
        ],
        history: [
          {
            historyId: 1,
            designId: 11,
            versionNumber: 2,
            actionType: 'SUBMITTED',
            changeReason: 'Updated dimensions',
            changedByName: 'Kasun PM',
            changedAt: '2026-12-02T10:00:00Z',
          },
        ],
        canApprove: true,
        canRequestRevision: true,
        canResubmit: false,
      },
      designError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: null,
    });

    assert.ok(html.includes('action="/designs/11/approve"'));
    assert.ok(html.includes('action="/designs/11/request-revision"'));
    assert.ok(html.includes('src="/designs/11/file"'));
    assert.ok(html.includes('SUBMITTED'));
  });

  it('wires /designs sidebar links in owner, pm, and shared shell views', () => {
    const ownerEjs = fs.readFileSync(path.join(viewsRoot, 'dashboards/owner.ejs'), 'utf8');
    const pmEjs = fs.readFileSync(path.join(viewsRoot, 'dashboards/pm.ejs'), 'utf8');
    const shellEjs = fs.readFileSync(path.join(viewsRoot, 'partials/project-shell-start.ejs'), 'utf8');

    assert.ok(ownerEjs.includes('href="/designs"'));
    assert.ok(pmEjs.includes('href="/designs"'));
    assert.ok(shellEjs.includes('href="/designs"'));
  });
});
