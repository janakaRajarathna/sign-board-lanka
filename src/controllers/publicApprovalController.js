'use strict';

const fs = require('fs');
const approvalLinkService = require('../services/approvalLinkService');
const { generateToken } = require('../middleware/csrfProtection');
const { getClientIp, hashAuditIp } = require('../middleware/rateLimiters');

const GENERIC_INVALID_TITLE = 'Approval Link Unavailable';
const GENERIC_INVALID_MESSAGE = 'This approval link is invalid, expired, or no longer available. Please contact Sign Board Lanka if you need a new link.';

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function sendGenericInvalid(req, res) {
  res.status(404);
  if (wantsJson(req)) {
    return res.json({ error: GENERIC_INVALID_MESSAGE });
  }
  return res.render('public/approval-error', {
    statusCode: 404,
    title: GENERIC_INVALID_TITLE,
    message: GENERIC_INVALID_MESSAGE,
  });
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

async function getPublicApprovalPage(req, res, next) {
  try {
    const rawToken = req.params.token;
    const ipHash = hashAuditIp(getClientIp(req));
    const userAgent = req.get('user-agent') || null;

    const resolved = await approvalLinkService.resolvePublicLinkByToken(rawToken, {
      ipHash,
      userAgent,
      logView: true,
    });

    if (!resolved) {
      return sendGenericInvalid(req, res);
    }

    const csrfToken = generateToken(req);

    // Explicitly persist anonymous session so the CSRF token exists when the customer submits POST
    if (req.session && typeof req.session.save === 'function') {
      await new Promise((resolve, reject) => {
        req.session.save((err) => (err ? reject(err) : resolve()));
      });
    }

    if (resolved.resourceType === 'PROJECT') {
      const submittedTarget = typeof req.query?.submitted === 'string'
        ? req.query.submitted.trim().toUpperCase()
        : null;
      return res.render('public/approval-portal', {
        token: rawToken,
        csrfToken,
        approval: resolved,
        formError: null,
        errorTarget: null,
        submittedTarget: ['DESIGN', 'QUOTATION', 'INVOICE'].includes(submittedTarget) ? submittedTarget : null,
        selectedDecision: '',
        comment: '',
        formatDate,
        formatDateTime,
      });
    }

    if (resolved.resourceType === 'DESIGN') {
      return res.render('public/approval-design', {
        token: rawToken,
        csrfToken,
        approval: resolved,
        formError: null,
        selectedDecision: '',
        comment: '',
        formatDate,
        formatDateTime,
      });
    }

    if (resolved.resourceType === 'INVOICE') {
      return res.render('public/approval-portal', {
        token: rawToken,
        csrfToken,
        approval: {
          ...resolved,
          design: null,
          quotation: null,
          invoice: {
            ...resolved.invoice,
            submittedDecision: null,
            canDecide: true,
          },
        },
        formError: null,
        errorTarget: null,
        submittedTarget: null,
        selectedDecision: '',
        comment: '',
        formatDate,
        formatDateTime,
      });
    }

    return res.render('public/approval-quotation', {
      token: rawToken,
      csrfToken,
      approval: resolved,
      formError: null,
      selectedDecision: '',
      comment: '',
      formatDate,
      formatDateTime,
    });
  } catch (err) {
    return next(err);
  }
}

async function getPublicDesignFile(req, res, next) {
  try {
    const rawToken = req.params.token;
    const ipHash = hashAuditIp(getClientIp(req));
    const userAgent = req.get('user-agent') || null;

    const fileMeta = await approvalLinkService.getPublicDesignFileByToken(rawToken, {
      ipHash,
      userAgent,
    });

    if (!fileMeta) {
      return sendGenericInvalid(req, res);
    }

    if (!fs.existsSync(fileMeta.diskPath)) {
      return sendGenericInvalid(req, res);
    }

    const safeDownloadName = String(fileMeta.originalFilename || 'design-file')
      .replace(/[\r\n"]/g, '_')
      .slice(0, 180);

    res.setHeader('Content-Type', fileMeta.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `inline; filename="${safeDownloadName}"`);

    const stream = fs.createReadStream(fileMeta.diskPath);
    stream.on('error', () => {
      if (!res.headersSent) {
        sendGenericInvalid(req, res);
      }
    });
    return stream.pipe(res);
  } catch (err) {
    return next(err);
  }
}

async function postPublicDecision(req, res, next) {
  try {
    const rawToken = req.params.token;
    const ipHash = hashAuditIp(getClientIp(req));
    const userAgent = req.get('user-agent') || null;
    const decision = req.body && req.body.decision;
    const comment = req.body && req.body.comment;
    const targetResourceType = req.body && req.body.targetResourceType;

    const result = await approvalLinkService.submitPublicDecision({
      rawToken,
      decision,
      comment,
      targetResourceType,
      ipHash,
      userAgent,
    });

    if (!result.ok) {
      if (result.reason === 'INVALID') {
        return sendGenericInvalid(req, res);
      }

      if (wantsJson(req)) {
        return res.status(400).json({ error: result.message });
      }

      const resolved = await approvalLinkService.resolvePublicLinkByToken(rawToken, {
        ipHash,
        userAgent,
        logView: false,
      });
      if (!resolved) {
        return sendGenericInvalid(req, res);
      }

      if (resolved.resourceType === 'PROJECT' || resolved.resourceType === 'INVOICE') {
        const errTarget = typeof targetResourceType === 'string' ? targetResourceType.trim().toUpperCase() : resolved.resourceType;
        return res.status(400).render('public/approval-portal', {
          token: rawToken,
          csrfToken: generateToken(req),
          approval: resolved.resourceType === 'INVOICE'
            ? {
                ...resolved,
                design: null,
                quotation: null,
                invoice: { ...resolved.invoice, submittedDecision: null, canDecide: true },
              }
            : resolved,
          formError: result.message,
          errorTarget: errTarget,
          submittedTarget: null,
          selectedDecision: typeof decision === 'string' ? decision : '',
          comment: typeof comment === 'string' ? comment : '',
          formatDate,
          formatDateTime,
        });
      }

      const template = resolved.resourceType === 'DESIGN'
        ? 'public/approval-design'
        : 'public/approval-quotation';

      return res.status(400).render(template, {
        token: rawToken,
        csrfToken: generateToken(req),
        approval: resolved,
        formError: result.message,
        selectedDecision: typeof decision === 'string' ? decision : '',
        comment: typeof comment === 'string' ? comment : '',
        formatDate,
        formatDateTime,
      });
    }

    if (wantsJson(req)) {
      return res.status(201).json({
        status: 'recorded',
        decision: result.decision,
      });
    }

    // If this submission came from the unified PROJECT portal, redirect back to
    // the same single page so the customer can review/decide on the remaining items.
    const submittedFromUnified = typeof targetResourceType === 'string' && targetResourceType.trim() !== '';
    if (submittedFromUnified) {
      const targetKey = result.decision.resourceType;
      return res.redirect(`/approve/${encodeURIComponent(rawToken)}?submitted=${encodeURIComponent(targetKey)}#section-${targetKey.toLowerCase()}`);
    }

    return res.status(200).render('public/approval-submitted', {
      decision: result.decision,
      formatDateTime,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getPublicApprovalPage,
  getPublicDesignFile,
  postPublicDecision,
};
