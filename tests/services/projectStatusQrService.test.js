'use strict';

const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const ejs = require('ejs');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
const origDbCache = require.cache[databaseConfigPath];
const mockPool = { query: async () => ({ rows: [] }) };
require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: mockPool,
};

const projectStatusQrService = require('../../src/services/projectStatusQrService');
const projectStatusController = require('../../src/controllers/projectStatusController');

describe('projectStatusQrService & public project status page', () => {
  const origSecret = process.env.PROJECT_STATUS_QR_SECRET;

  after(() => {
    if (origDbCache) require.cache[databaseConfigPath] = origDbCache;
    else delete require.cache[databaseConfigPath];
  });

  beforeEach(() => {
    process.env.PROJECT_STATUS_QR_SECRET = 'test-project-status-secret-32-chars!!';
    mockPool.query = async () => ({ rows: [] });
  });

  afterEach(() => {
    mockPool.query = async () => ({ rows: [] });
    if (origSecret === undefined) {
      delete process.env.PROJECT_STATUS_QR_SECRET;
    } else {
      process.env.PROJECT_STATUS_QR_SECRET = origSecret;
    }
  });

  it('creates and verifies HMAC-SHA256 project status tokens and rejects tampered tokens', () => {
    const token = projectStatusQrService.createProjectStatusToken(42);
    assert.match(token, /^42\.[0-9a-f]{64}$/);
    assert.equal(projectStatusQrService.verifyProjectStatusToken(token), '42');

    // Tampered project ID
    const [, sig] = token.split('.');
    assert.equal(projectStatusQrService.verifyProjectStatusToken(`43.${sig}`), null);

    // Tampered signature
    const badSig = (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1);
    assert.equal(projectStatusQrService.verifyProjectStatusToken(`42.${badSig}`), null);

    // Malformed
    assert.equal(projectStatusQrService.verifyProjectStatusToken('not-a-token'), null);
  });

  it('builds QR data URL and tracking URL for a registered project', async () => {
    const assets = await projectStatusQrService.buildProjectStatusQrAssets({
      projectId: 7,
      baseUrl: 'https://erp.signboardlanka.lk',
    });

    assert.ok(assets.trackUrl.startsWith('https://erp.signboardlanka.lk/track/7.'));
    assert.ok(assets.qrDataUrl.startsWith('data:image/png;base64,'));
  });

  it('returns customer-safe project status and 8-stage progress without internal budgets/reasons', async () => {
    const token = projectStatusQrService.createProjectStatusToken(7);

    mockPool.query = async (sql) => {
      if (sql.includes('FROM public.projects p')) {
        return {
          rows: [{
            project_id: 7,
            project_code: 'PRJ-2026-007',
            project_name: 'Main Road LED Signboard',
            project_status: 'ACTIVE',
            created_at: '2026-12-01T08:00:00Z',
            completed_at: null,
            customer_name: 'Lanka Mart',
            current_stage_order: 3,
            current_stage_name: 'Design',
          }],
        };
      }
      if (sql.includes('FROM public.project_stages')) {
        return {
          rows: [
            { stage_order: 1, stage_name: 'Registration' },
            { stage_order: 2, stage_name: 'Site Visit' },
            { stage_order: 3, stage_name: 'Design' },
            { stage_order: 4, stage_name: 'Budget & Quotation' },
          ],
        };
      }
      if (sql.includes('FROM public.project_status_history')) {
        return {
          rows: [
            { new_stage_name: 'Design', changed_at: '2026-12-03T10:00:00Z' },
          ],
        };
      }
      return { rows: [] };
    };

    const data = await projectStatusQrService.getPublicProjectStatusByToken(token);
    assert.equal(data.projectCode, 'PRJ-2026-007');
    assert.equal(data.customerName, 'Lanka Mart');
    assert.equal(data.currentStage.stageOrder, 3);
    assert.deepStrictEqual(data.stages.map((s) => s.state), ['completed', 'completed', 'current', 'upcoming']);

    const html = await ejs.renderFile(
      path.resolve(__dirname, '../../views/public/project-status.ejs'),
      {
        statusData: data,
        formatDate: () => '01 Dec 2026',
        formatDateTime: () => '03 Dec 2026 10:00 AM',
      }
    );
    assert.ok(html.includes('PRJ-2026-007'));
    assert.ok(html.includes('Main Road LED Signboard'));
    assert.ok(html.includes('Lanka Mart'));
    assert.ok(html.includes('Current Stage (3 of 4)'));
    assert.ok(!html.includes('budget'));
  });

  it('returns 404 generic error page when /track/:token is invalid', async () => {
    let renderedView = null;
    let statusCode = 200;
    const res = {
      status(c) { statusCode = c; return this; },
      render(v, d) { renderedView = { v, d }; return this; },
    };

    await projectStatusController.getPublicProjectStatus(
      { params: { token: 'invalid' }, accepts: () => 'html' },
      res,
      (err) => { throw err; }
    );

    assert.equal(statusCode, 404);
    assert.equal(renderedView.v, 'public/approval-error');
    assert.equal(renderedView.d.title, 'Project Status Unavailable');
  });
});
