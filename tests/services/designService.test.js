'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
let mockQueryFn = async () => ({ rows: [] });
let mockClientQueryFn = async () => ({ rows: [] });
let mockClientReleased = false;

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQueryFn(...args),
    connect: async () => {
      mockClientReleased = false;
      return {
        query: async (...args) => mockClientQueryFn(...args),
        release: () => {
          mockClientReleased = true;
        },
      };
    },
  },
};

const designService = require('../../src/services/designService');

describe('designService', () => {
  let executedQueries;
  const createdFiles = [];

  beforeEach(() => {
    executedQueries = [];
    mockClientReleased = false;
    mockQueryFn = async () => ({ rows: [] });
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      return { rows: [] };
    };
  });

  afterEach(async () => {
    for (const filePath of createdFiles.splice(0)) {
      try {
        await fs.promises.unlink(filePath);
      } catch (_err) {
        // ignore
      }
    }
  });

  it('rejects ACCOUNTS role across service methods with 403', async () => {
    await assert.rejects(
      () => designService.listDesigns({ userId: 3, role: 'ACCOUNTS' }),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      () => designService.submitDesign({ userId: 3, role: 'ACCOUNTS', projectId: 1 }),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      () => designService.approveDesign({ userId: 3, role: 'ACCOUNTS', designId: 1 }),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      () => designService.requestDesignRevision({ userId: 3, role: 'ACCOUNTS', designId: 1, revisionReason: 'No' }),
      (err) => err.statusCode === 403
    );
  });

  it('resolveSafeStoragePath prevents path traversal', () => {
    assert.strictEqual(designService.resolveSafeStoragePath('../secret.pdf'), null);
    assert.strictEqual(designService.resolveSafeStoragePath('..\\secret.pdf'), null);
    assert.strictEqual(designService.resolveSafeStoragePath('sub/file.pdf'), null);
    assert.strictEqual(designService.resolveSafeStoragePath(''), null);
    const valid = designService.resolveSafeStoragePath('design-123.pdf');
    assert.ok(valid && valid.endsWith(path.join('storage', 'designs', 'design-123.pdf')));
  });

  it('submitDesign validates magic bytes, stores private file, and inserts PENDING version in transaction', async () => {
    let insertedStoredFilename = null;
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.projects')) {
        return { rows: [{ project_id: 5, project_status: 'ACTIVE', stage_order: 3, stage_name: 'DESIGN' }] };
      }
      if (sql.includes('FROM public.project_assignments')) {
        return { rows: [{ ok: 1 }] };
      }
      if (sql.includes('FROM public.design_versions') && sql.includes("IN ('PENDING', 'APPROVED')")) {
        return { rows: [] };
      }
      if (sql.includes('MAX(version_number)')) {
        return { rows: [{ next_version: 2 }] };
      }
      if (sql.includes('INSERT INTO public.design_versions')) {
        insertedStoredFilename = params[4];
        createdFiles.push(designService.resolveSafeStoragePath(insertedStoredFilename));
        return {
          rows: [{ design_id: '15', project_id: '5', version_number: 2, approval_status: 'PENDING', created_at: new Date() }],
        };
      }
      if (sql.includes('capture_document_branding_snapshot')) {
        return { rows: [{ snapshot_id: '91' }] };
      }
      return { rows: [] };
    };

    const pngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const created = await designService.submitDesign({
      userId: 2,
      role: 'PROJECT_MANAGER',
      projectId: 5,
      designNotes: 'Revised fascia',
      file: {
        originalname: '../../evil-name.png',
        mimetype: 'image/png',
        buffer: pngBuffer,
      },
    });

    assert.strictEqual(created.designId, 15);
    assert.strictEqual(created.versionNumber, 2);
    assert.strictEqual(created.approvalStatus, 'PENDING');
    assert.strictEqual(mockClientReleased, true);
    assert.ok(insertedStoredFilename && insertedStoredFilename.startsWith('design-') && insertedStoredFilename.endsWith('.png'));

    assert.strictEqual(executedQueries[0].sql, 'BEGIN');
    assert.match(executedQueries[1].sql, /set_config\('app\.current_user_id', \$1, true\)/);
    assert.deepStrictEqual(executedQueries[1].params, ['2']);
    assert.strictEqual(executedQueries[executedQueries.length - 1].sql, 'COMMIT');
  });

  it('submitDesign rolls back transaction and unlinks stored file when branding snapshot capture fails', async () => {
    let storedPath = null;
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.projects')) {
        return { rows: [{ project_id: 5, project_status: 'ACTIVE', stage_order: 3, stage_name: 'DESIGN' }] };
      }
      if (sql.includes('FROM public.project_assignments')) {
        return { rows: [{ ok: 1 }] };
      }
      if (sql.includes('FROM public.design_versions') && sql.includes("IN ('PENDING', 'APPROVED')")) {
        return { rows: [] };
      }
      if (sql.includes('MAX(version_number)')) {
        return { rows: [{ next_version: 2 }] };
      }
      if (sql.includes('INSERT INTO public.design_versions')) {
        storedPath = designService.resolveSafeStoragePath(params[4]);
        createdFiles.push(storedPath);
        return {
          rows: [{ design_id: '16', project_id: '5', version_number: 2, approval_status: 'PENDING', created_at: new Date() }],
        };
      }
      if (sql.includes('capture_document_branding_snapshot')) {
        const err = new Error('Finance Settings have not been initialized');
        err.code = '23514';
        throw err;
      }
      return { rows: [] };
    };

    const pngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    await assert.rejects(
      () =>
        designService.submitDesign({
          userId: 2,
          role: 'PROJECT_MANAGER',
          projectId: 5,
          designNotes: 'Should rollback',
          file: { originalname: 'test.png', mimetype: 'image/png', buffer: pngBuffer },
        }),
      (err) => err.name === 'DesignError' && err.statusCode === 409
    );

    assert.ok(executedQueries.some((q) => q.sql === 'ROLLBACK'));
    assert.ok(!executedQueries.some((q) => q.sql === 'COMMIT'));
    assert.strictEqual(fs.existsSync(storedPath), false);
    assert.strictEqual(mockClientReleased, true);
  });

  it('submitDesign rejects spoofed magic bytes with 400', async () => {
    await assert.rejects(
      () =>
        designService.submitDesign({
          userId: 2,
          role: 'PROJECT_MANAGER',
          projectId: 5,
          designNotes: '',
          file: {
            originalname: 'fake.pdf',
            mimetype: 'application/pdf',
            buffer: Buffer.from('NOT_A_PDF_FILE'),
          },
        }),
      (err) => err.statusCode === 400 && Boolean(err.fieldErrors.designFile)
    );
  });

  it('approveDesign approves PENDING design and calls change_project_stage in the SAME transaction', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.design_versions') && sql.includes('FOR UPDATE')) {
        return { rows: [{ design_id: 15, project_id: 5, version_number: 2, approval_status: 'PENDING' }] };
      }
      if (sql.includes('FROM public.projects p') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{ project_id: 5, project_status: 'ACTIVE', current_stage_id: 3, stage_order: 3, stage_name: 'DESIGN' }],
        };
      }
      if (sql.includes('FROM public.project_stages')) {
        return { rows: [{ stage_id: 4 }] };
      }
      return { rows: [] };
    };

    const result = await designService.approveDesign({ userId: 1, role: 'OWNER', designId: 15 });
    assert.strictEqual(result.approvalStatus, 'APPROVED');
    assert.strictEqual(result.stageAdvanced, true);
    assert.strictEqual(mockClientReleased, true);

    assert.strictEqual(executedQueries[0].sql, 'BEGIN');
    assert.match(executedQueries[1].sql, /set_config\('app\.current_user_id', \$1, true\)/);
    assert.ok(executedQueries.some((q) => q.sql.includes("UPDATE public.design_versions") && q.sql.includes("'APPROVED'")));
    const stageCall = executedQueries.find((q) => q.sql.includes('public.change_project_stage'));
    assert.ok(stageCall);
    assert.deepStrictEqual(stageCall.params.slice(0, 4), [5, 1, 4, false]);
    assert.strictEqual(executedQueries[executedQueries.length - 1].sql, 'COMMIT');
  });

  it('approveDesign rejects duplicate approval on already APPROVED design with 409', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.design_versions') && sql.includes('FOR UPDATE')) {
        return { rows: [{ design_id: 15, project_id: 5, version_number: 2, approval_status: 'APPROVED' }] };
      }
      return { rows: [] };
    };

    await assert.rejects(
      () => designService.approveDesign({ userId: 1, role: 'OWNER', designId: 15 }),
      (err) => err.statusCode === 409
    );
    assert.strictEqual(executedQueries[executedQueries.length - 1].sql, 'ROLLBACK');
  });

  it('requestDesignRevision requires reason and updates status to REJECTED without advancing stage', async () => {
    await assert.rejects(
      () => designService.requestDesignRevision({ userId: 1, role: 'OWNER', designId: 15, revisionReason: '   ' }),
      (err) => err.statusCode === 400 && Boolean(err.fieldErrors.revisionReason)
    );

    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.design_versions') && sql.includes('FOR UPDATE')) {
        return { rows: [{ design_id: 15, project_id: 5, version_number: 2, approval_status: 'PENDING' }] };
      }
      if (sql.includes('FROM public.projects') && sql.includes('FOR SHARE')) {
        return { rows: [{ project_id: 5, project_status: 'ACTIVE' }] };
      }
      return { rows: [] };
    };

    const result = await designService.requestDesignRevision({
      userId: 1,
      role: 'OWNER',
      designId: 15,
      revisionReason: 'Logo contrast too low',
    });
    assert.strictEqual(result.approvalStatus, 'REJECTED');
    assert.strictEqual(result.revisionReason, 'Logo contrast too low');
    assert.strictEqual(executedQueries.some((q) => q.sql.includes('change_project_stage')), false);
    assert.strictEqual(executedQueries[executedQueries.length - 1].sql, 'COMMIT');
  });

  it('getDesignFileForDownload denies unassigned PM with 403', async () => {
    mockQueryFn = async (sql) => {
      if (sql.includes('FROM public.design_versions')) {
        return {
          rows: [
            {
              design_id: 15,
              project_id: 99,
              original_filename: 'design.pdf',
              stored_filename: 'design-abc.pdf',
              mime_type: 'application/pdf',
              file_size: 1200,
            },
          ],
        };
      }
      if (sql.includes('FROM public.project_assignments')) {
        return { rows: [] };
      }
      return { rows: [] };
    };

    await assert.rejects(
      () => designService.getDesignFileForDownload({ userId: 2, role: 'PROJECT_MANAGER', designId: 15 }),
      (err) => err.statusCode === 403
    );
  });

  it('denies PM from viewing design details or downloading files for COMPLETED or CANCELLED projects while preserving OWNER access', async () => {
    for (const inactiveStatus of ['COMPLETED', 'CANCELLED']) {
      mockQueryFn = async (sql) => {
        if (sql.includes('FROM public.design_versions dv') && sql.includes('WHERE dv.design_id = $1')) {
          return {
            rows: [
              {
                design_id: 15,
                project_id: 5,
                project_code: 'PRJ-005',
                project_name: 'Signage',
                project_status: inactiveStatus,
                customer_name: 'Acme',
                stage_order: 3,
                stage_name: 'DESIGN',
                version_number: 1,
                original_filename: 'design.pdf',
                stored_filename: 'design-abc.pdf',
                mime_type: 'application/pdf',
                file_size: 1200,
                approval_status: 'APPROVED',
                created_by: 2,
                created_by_name: 'PM',
                created_at: new Date(),
              },
            ],
          };
        }
        if (sql.includes('FROM public.project_assignments')) {
          return { rows: [{ ok: 1 }] };
        }
        return { rows: [] };
      };

      await assert.rejects(
        () => designService.getDesignDetails({ userId: 2, role: 'PROJECT_MANAGER', designId: 15 }),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => designService.getDesignFileForDownload({ userId: 2, role: 'PROJECT_MANAGER', designId: 15 }),
        (err) => err.statusCode === 403
      );

      // OWNER retains access to inactive projects
      const ownerDetails = await designService.getDesignDetails({ userId: 1, role: 'OWNER', designId: 15 });
      assert.strictEqual(ownerDetails.projectStatus, inactiveStatus);
      const ownerFile = await designService.getDesignFileForDownload({ userId: 1, role: 'OWNER', designId: 15 });
      assert.strictEqual(ownerFile.designId, 15);
    }
  });

  it('enforces Stage 3 (DESIGN) eligibility in listPmAssignedProjectsForDesign and submitDesign, and allows REJECTED resubmission at Stage 3', async () => {
    mockQueryFn = async () => ({
      rows: [
        {
          project_id: 5,
          project_code: 'PRJ-005',
          project_name: 'Stage 2 Project',
          customer_name: 'Acme',
          stage_order: 2,
          stage_name: 'SITE_VISIT',
          latest_design_id: null,
          latest_version_number: null,
          latest_approval_status: null,
          latest_revision_reason: null,
          has_pending: false,
          has_approved: false,
        },
        {
          project_id: 6,
          project_code: 'PRJ-006',
          project_name: 'Stage 3 Rejected Project',
          customer_name: 'Beta',
          stage_order: 3,
          stage_name: 'DESIGN',
          latest_design_id: 20,
          latest_version_number: 1,
          latest_approval_status: 'REJECTED',
          latest_revision_reason: 'Fix dimensions',
          has_pending: false,
          has_approved: false,
        },
      ],
    });

    const pmProjects = await designService.listPmAssignedProjectsForDesign(2);
    assert.strictEqual(pmProjects[0].canSubmit, false);
    assert.strictEqual(pmProjects[1].canSubmit, true);
    assert.strictEqual(pmProjects[1].nextVersionNumber, 2);

    // Reject submitDesign outside Stage 3
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.projects')) {
        return { rows: [{ project_id: 5, project_status: 'ACTIVE', stage_order: 2, stage_name: 'SITE_VISIT' }] };
      }
      if (sql.includes('FROM public.project_assignments')) {
        return { rows: [{ ok: 1 }] };
      }
      return { rows: [] };
    };

    const pngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    await assert.rejects(
      () =>
        designService.submitDesign({
          userId: 2,
          role: 'PROJECT_MANAGER',
          projectId: 5,
          designNotes: 'Too early',
          file: { originalname: 'v1.png', mimetype: 'image/png', buffer: pngBuffer },
        }),
      (err) => err.statusCode === 409
    );
    assert.strictEqual(executedQueries[executedQueries.length - 1].sql, 'ROLLBACK');
  });

  it('rejects OWNER approval outside Stage 3 and rolls back atomically if change_project_stage fails', async () => {
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.design_versions') && sql.includes('FOR UPDATE')) {
        return { rows: [{ design_id: 15, project_id: 5, version_number: 1, approval_status: 'PENDING' }] };
      }
      if (sql.includes('FROM public.projects p') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{ project_id: 5, project_status: 'ACTIVE', current_stage_id: 2, stage_order: 2, stage_name: 'SITE_VISIT' }],
        };
      }
      return { rows: [] };
    };

    await assert.rejects(
      () => designService.approveDesign({ userId: 1, role: 'OWNER', designId: 15 }),
      (err) => err.statusCode === 409
    );
    assert.strictEqual(executedQueries.some((q) => q.sql.includes('UPDATE public.design_versions')), false);
    assert.strictEqual(executedQueries[executedQueries.length - 1].sql, 'ROLLBACK');

    // Now test atomic rollback when change_project_stage throws
    executedQueries = [];
    mockClientQueryFn = async (sql, params) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM public.design_versions') && sql.includes('FOR UPDATE')) {
        return { rows: [{ design_id: 15, project_id: 5, version_number: 1, approval_status: 'PENDING' }] };
      }
      if (sql.includes('FROM public.projects p') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{ project_id: 5, project_status: 'ACTIVE', current_stage_id: 3, stage_order: 3, stage_name: 'DESIGN' }],
        };
      }
      if (sql.includes('FROM public.project_stages')) {
        return { rows: [{ stage_id: 4 }] };
      }
      if (sql.includes('public.change_project_stage')) {
        const err = new Error('Stage transition failed');
        err.code = 'P0001';
        throw err;
      }
      return { rows: [] };
    };

    await assert.rejects(
      () => designService.approveDesign({ userId: 1, role: 'OWNER', designId: 15 }),
      (err) => err.statusCode === 400
    );
    assert.strictEqual(executedQueries[executedQueries.length - 1].sql, 'ROLLBACK');
  });
});
