'use strict';

const approvalLinkService = require('../services/approvalLinkService');
const { ApprovalLinkError } = approvalLinkService;
const projectService = require('../services/projectService');
const emailService = require('../services/emailService');
const qrService = require('../services/qrService');
const { generateToken } = require('../middleware/csrfProtection');

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function getUser(req) {
  return req && req.session ? req.session.user : null;
}

function isSafeInternalPath(candidate) {
  return (
    typeof candidate === 'string' &&
    candidate.startsWith('/') &&
    !candidate.startsWith('//') &&
    !/[\r\n\\]/.test(candidate)
  );
}

function getSafeBackRedirect(req) {
  const raw = req && typeof req.get === 'function' ? req.get('referer') : null;
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  if (isSafeInternalPath(raw)) {
    return raw;
  }
  try {
    const parsed = new URL(raw);
    const host = req.get('host');
    if (host && parsed.host === host && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      const pathAndQuery = `${parsed.pathname}${parsed.search}`;
      return isSafeInternalPath(pathAndQuery) ? pathAndQuery : null;
    }
  } catch (_err) {
    return null;
  }
  return null;
}

function deriveBaseUrl(req) {
  const configured = typeof process.env.APP_BASE_URL === 'string' ? process.env.APP_BASE_URL.trim() : '';
  if (configured !== '') {
    return configured;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new ApprovalLinkError('APP_BASE_URL must be configured in production.', {
      statusCode: 500,
      code: 'MISSING_BASE_URL',
    });
  }
  // In non-production only, allow localhost fallback when explicitly running locally without APP_BASE_URL.
  const host = req && typeof req.get === 'function' ? req.get('host') : '';
  if (host && /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) {
    return `${req.protocol === 'https' ? 'https' : 'http'}://${host}`;
  }
  throw new ApprovalLinkError('APP_BASE_URL is not configured.', {
    statusCode: 500,
    code: 'MISSING_BASE_URL',
  });
}

function handleError(req, res, err) {
  if (err instanceof ApprovalLinkError || (err && err.name === 'ApprovalLinkError')) {
    const status = err.statusCode || 400;
    if (wantsJson(req)) {
      return res.status(status).json({ error: err.message });
    }
    return res.status(status).type('html').send(err.message);
  }
  const status = 500;
  if (wantsJson(req)) {
    return res.status(status).json({ error: 'Internal server error' });
  }
  return res.status(status).type('html').send('Internal server error');
}

async function postCreateApprovalLink(req, res) {
  try {
    const user = getUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const resourceType = String((req.body && req.body.resourceType) || '').trim().toUpperCase();
    const resourceId = req.body && req.body.resourceId;

    const created = await approvalLinkService.createOrRotateApprovalLink({
      userId: user.userId,
      role: user.role,
      resourceType,
      resourceId,
      baseUrl: deriveBaseUrl(req),
    });

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    if (wantsJson(req)) {
      return res.status(201).json(created);
    }

    let customerEmail = '';
    let customerName = '';
    let projectCode = '';
    let projectName = '';
    try {
      const proj = await projectService.getProjectDetails(created.projectId);
      if (proj) {
        projectCode = proj.projectCode || '';
        projectName = proj.projectName || '';
        customerEmail = (proj.customer && proj.customer.email) || '';
        customerName = (proj.customer && proj.customer.fullName) || '';
      }
    } catch (_err) {
      // Non-fatal: still display the one-time approval link & QR
    }

    return res.status(201).render('approval-links/created', {
      user,
      csrfToken: generateToken(req),
      link: created,
      customerEmail,
      customerName,
      projectCode,
      projectName,
      smtpConfigured: emailService.isSmtpConfigured(),
      emailSent: false,
      emailRecipient: null,
      emailError: null,
    });
  } catch (err) {
    return handleError(req, res, err);
  }
}

async function postRevokeApprovalLink(req, res) {
  try {
    const user = getUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const result = await approvalLinkService.revokeApprovalLink({
      userId: user.userId,
      role: user.role,
      linkId: req.params.linkId,
      reason: req.body && req.body.reason,
    });

    if (wantsJson(req)) {
      return res.status(200).json(result);
    }
    const back = getSafeBackRedirect(req);
    if (back) {
      return res.redirect(back);
    }
    return res.status(200).json(result);
  } catch (err) {
    return handleError(req, res, err);
  }
}

async function postAcknowledgeDecision(req, res) {
  try {
    const user = getUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const result = await approvalLinkService.acknowledgeCustomerDecision({
      userId: user.userId,
      role: user.role,
      decisionId: req.params.decisionId,
      notes: req.body && req.body.notes,
    });

    if (wantsJson(req)) {
      return res.status(201).json(result);
    }
    const back = getSafeBackRedirect(req);
    if (back) {
      return res.redirect(back);
    }
    return res.status(201).json(result);
  } catch (err) {
    return handleError(req, res, err);
  }
}

async function getResourceApprovalLinks(req, res) {
  try {
    const user = getUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const data = await approvalLinkService.listApprovalLinksForResource({
      userId: user.userId,
      role: user.role,
      resourceType: req.params.resourceType,
      resourceId: req.params.resourceId,
    });
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.status(200).json(data);
  } catch (err) {
    return handleError(req, res, err);
  }
}

async function postSendApprovalLinkEmail(req, res) {
  try {
    const user = getUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const body = req.body || {};
    const resourceType = String(body.resourceType || 'PROJECT').trim().toUpperCase();
    const projectId = body.projectId ? String(body.projectId).trim() : '';
    const designId = body.designId ? String(body.designId).trim() : null;
    const quotationId = body.quotationId ? String(body.quotationId).trim() : null;
    const invoiceId = body.invoiceId ? String(body.invoiceId).trim() : null;
    const versionNumber = body.versionNumber ? Number(body.versionNumber) : null;
    const expiresAt = body.expiresAt ? String(body.expiresAt).trim() : null;
    const approvalUrl = typeof body.approvalUrl === 'string' ? body.approvalUrl.trim() : '';
    const toEmail = typeof body.toEmail === 'string' ? body.toEmail.trim() : '';

    // Strictly validate approvalUrl belongs to this app's origin and /approve/ path
    let expectedOrigin;
    try {
      expectedOrigin = new URL(deriveBaseUrl(req)).origin;
    } catch (_err) {
      expectedOrigin = null;
    }

    let parsedApprovalUrl = null;
    try {
      parsedApprovalUrl = new URL(approvalUrl);
    } catch (_err) {
      parsedApprovalUrl = null;
    }

    if (
      !parsedApprovalUrl ||
      !expectedOrigin ||
      parsedApprovalUrl.origin !== expectedOrigin ||
      !/^\/approve\/[A-Za-z0-9_-]+$/.test(parsedApprovalUrl.pathname)
    ) {
      const msg = 'Invalid approval URL for email delivery.';
      if (wantsJson(req)) {
        return res.status(400).json({ error: msg });
      }
      return res.status(400).type('html').send(msg);
    }

    const safeApprovalUrl = parsedApprovalUrl.toString();
    const [qrDataUrl, qrPngBuffer] = await Promise.all([
      qrService.generateQrDataUrl(safeApprovalUrl),
      qrService.generateQrPngBuffer(safeApprovalUrl),
    ]);

    let customerName = '';
    let projectCode = '';
    let projectName = '';
    let defaultEmail = toEmail;
    if (projectId && /^[1-9]\d*$/.test(projectId)) {
      try {
        const proj = await projectService.getProjectDetails(projectId);
        if (proj) {
          projectCode = proj.projectCode || '';
          projectName = proj.projectName || '';
          customerName = (proj.customer && proj.customer.fullName) || '';
          if (!defaultEmail && proj.customer && proj.customer.email) {
            defaultEmail = proj.customer.email;
          }
        }
      } catch (_err) {
        // Proceed with provided email if lookup fails
      }
    }

    const link = {
      resourceType,
      projectId,
      designId,
      quotationId,
      invoiceId,
      versionNumber: versionNumber || 1,
      expiresAt,
      approvalUrl: safeApprovalUrl,
      qrDataUrl,
    };

    try {
      const sent = await emailService.sendCustomerApprovalLinkEmail({
        toEmail: defaultEmail,
        customerName,
        projectCode,
        projectName,
        resourceType,
        versionNumber: versionNumber || 1,
        approvalUrl: safeApprovalUrl,
        expiresAt,
        qrPngBuffer,
      });

      if (wantsJson(req)) {
        return res.status(200).json({ sent: true, recipient: sent.recipient, messageId: sent.messageId });
      }

      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      return res.status(200).render('approval-links/created', {
        user,
        csrfToken: generateToken(req),
        link,
        customerEmail: sent.recipient,
        customerName,
        projectCode,
        projectName,
        smtpConfigured: emailService.isSmtpConfigured(),
        emailSent: true,
        emailRecipient: sent.recipient,
        emailError: null,
      });
    } catch (err) {
      if (err && err.name === 'EmailError') {
        const status = err.statusCode || 400;
        if (wantsJson(req)) {
          return res.status(status).json({ error: err.message });
        }
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        return res.status(status).render('approval-links/created', {
          user,
          csrfToken: generateToken(req),
          link,
          customerEmail: defaultEmail,
          customerName,
          projectCode,
          projectName,
          smtpConfigured: emailService.isSmtpConfigured(),
          emailSent: false,
          emailRecipient: null,
          emailError: err.message,
        });
      }
      throw err;
    }
  } catch (err) {
    return handleError(req, res, err);
  }
}

module.exports = {
  postCreateApprovalLink,
  postRevokeApprovalLink,
  postAcknowledgeDecision,
  postSendApprovalLinkEmail,
  getResourceApprovalLinks,
  isSafeInternalPath,
  getSafeBackRedirect,
  deriveBaseUrl,
};
