'use strict';

const projectStatusQrService = require('../services/projectStatusQrService');

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function formatDate(val) {
  if (!val) return '—';
  const dt = new Date(val);
  if (Number.isNaN(dt.getTime())) return String(val);
  return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatDateTime(val) {
  if (!val) return '—';
  const dt = new Date(val);
  if (Number.isNaN(dt.getTime())) return String(val);
  return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) +
    ' ' +
    dt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
}

async function getPublicProjectStatus(req, res, next) {
  try {
    const statusData = await projectStatusQrService.getPublicProjectStatusByToken(req.params.token);
    if (!statusData) {
      res.status(404);
      const message = 'This project status link is invalid or no longer available. Please contact Sign Board Lanka for assistance.';
      if (wantsJson(req)) {
        return res.json({ error: message });
      }
      return res.render('public/approval-error', {
        statusCode: 404,
        title: 'Project Status Unavailable',
        message,
      });
    }

    if (wantsJson(req)) {
      return res.status(200).json(statusData);
    }

    return res.status(200).render('public/project-status', {
      statusData,
      formatDate,
      formatDateTime,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getPublicProjectStatus,
};
