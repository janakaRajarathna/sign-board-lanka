'use strict';

const operationalReportsService = require('../services/operationalReportsService');
const { OperationalReportsError, buildCsvContent } = operationalReportsService;
const { generateToken } = require('../middleware/csrfProtection');

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function getAuthorizedUser(req, res) {
  const user = req && req.session ? req.session.user : null;
  if (!user || typeof user !== 'object' || Array.isArray(user)) {
    res.status(401);
    if (wantsJson(req)) res.json({ error: 'Unauthorized' });
    else res.redirect('/login');
    return null;
  }
  if (!ALLOWED_ROLES.has(user.role)) {
    res.status(403);
    if (wantsJson(req)) res.json({ error: 'Forbidden' });
    else res.type('html').send('Forbidden');
    return null;
  }
  return user;
}

function formatIso(val) {
  if (!val) return '';
  try {
    const dt = new Date(val);
    return Number.isNaN(dt.getTime()) ? String(val) : dt.toISOString();
  } catch {
    return String(val);
  }
}

function toCsv(tab, rows) {
  if (tab === 'projects') {
    return {
      filename: 'projects-report.csv',
      csv: buildCsvContent(
        ['Project Code', 'Project Name', 'Customer', 'Stage', 'Status', 'PMs', 'Created At', 'Completed At'],
        rows.map((r) => [
          r.project_code,
          r.project_name,
          r.customer_name,
          `Stg ${r.stage_order}: ${r.stage_name}`,
          r.project_status,
          r.pm_names || '',
          formatIso(r.created_at),
          formatIso(r.completed_at),
        ])
      ),
    };
  }
  if (tab === 'quality') {
    return {
      filename: 'quality-checks-report.csv',
      csv: buildCsvContent(
        ['Project Code', 'Project Name', 'Stage', 'Result', 'Inspector', 'Date', 'Remarks'],
        rows.map((r) => [
          r.project_code,
          r.project_name,
          `Stg ${r.stage_order}: ${r.stage_name}`,
          r.result,
          r.inspector_name,
          formatIso(r.check_date),
          r.remarks || '',
        ])
      ),
    };
  }
  if (tab === 'installations') {
    return {
      filename: 'installations-report.csv',
      csv: buildCsvContent(
        ['Project Code', 'Project Name', 'Status', 'Scheduled Date', 'Team', 'Completed At', 'Verified By', 'Verified At', 'Cancel Reason'],
        rows.map((r) => [
          r.project_code,
          r.project_name,
          r.installation_status,
          formatIso(r.installation_date),
          r.team_details || '',
          formatIso(r.completed_at),
          r.verified_by_name || '',
          formatIso(r.verified_at),
          r.cancellation_reason || '',
        ])
      ),
    };
  }
  if (tab === 'feedback') {
    return {
      filename: 'customer-feedback-report.csv',
      csv: buildCsvContent(
        ['Project Code', 'Project Name', 'Customer', 'Rating', 'Comments', 'Recorded By', 'Date'],
        rows.map((r) => [
          r.project_code,
          r.project_name,
          r.customer_name,
          r.rating,
          r.comments || '',
          r.recorded_by_name,
          formatIso(r.feedback_date),
        ])
      ),
    };
  }
  return {
    filename: 'unified-project-history.csv',
    csv: buildCsvContent(
      ['Event Date', 'Project Code', 'Project Name', 'Module', 'Action', 'Actor', 'Details'],
      rows.map((r) => [
        formatIso(r.event_at),
        r.project_code,
        r.project_name,
        r.module,
        r.action,
        r.actor_name,
        r.details || '',
      ])
    ),
  };
}

async function getReports(req, res, next) {
  try {
    const user = getAuthorizedUser(req, res);
    if (!user) return;

    const q = req.query || {};
    const isCsv = String(q.export || '').toLowerCase() === 'csv';

    const report = await operationalReportsService.getOperationalReport({
      userId: user.userId,
      role: user.role,
      tab: q.tab,
      search: q.search,
      fromDate: q.fromDate,
      toDate: q.toDate,
      projectId: q.projectId,
      limit: isCsv ? 200 : 50,
    });

    if (isCsv) {
      const { filename, csv } = toCsv(report.tab, report.rows);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(csv);
    }

    if (wantsJson(req)) {
      return res.json(report);
    }

    return res.render('reports/index', {
      user,
      csrfToken: generateToken(req),
      report,
    });
  } catch (err) {
    if (err instanceof OperationalReportsError || (err && err.name === 'OperationalReportsError')) {
      return res.status(err.statusCode || 400).send(err.message);
    }
    return next(err);
  }
}

module.exports = {
  getReports,
};
