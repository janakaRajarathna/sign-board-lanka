'use strict';

const nodemailer = require('nodemailer');

class EmailError extends Error {
  constructor(message, { statusCode = 500, code = 'EMAIL_ERROR' } = {}) {
    super(message);
    this.name = 'EmailError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function readSmtpConfig() {
  const host = typeof process.env.SMTP_HOST === 'string' ? process.env.SMTP_HOST.trim() : '';
  const portRaw = typeof process.env.SMTP_PORT === 'string' ? process.env.SMTP_PORT.trim() : '587';
  const port = Number(portRaw);
  const secure = String(process.env.SMTP_SECURE || '').trim().toLowerCase() === 'true';
  const user = typeof process.env.SMTP_USER === 'string' ? process.env.SMTP_USER.trim() : '';
  const rawPass = typeof process.env.SMTP_PASS === 'string' ? process.env.SMTP_PASS : '';
  const pass = host.toLowerCase() === 'smtp.gmail.com' ? rawPass.replace(/\s+/g, '') : rawPass;
  const from = typeof process.env.SMTP_FROM === 'string' ? process.env.SMTP_FROM.trim() : '';

  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !from) {
    return null;
  }

  return {
    host,
    port,
    secure,
    auth: user ? { user, pass } : undefined,
    from,
  };
}

function isSmtpConfigured() {
  return readSmtpConfig() !== null;
}

function validateRecipientEmail(email) {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

async function sendProjectStatusQrEmail({
  toEmail,
  customerName,
  projectCode,
  projectName,
  trackUrl,
  qrPngBuffer,
  transportFactory = null,
} = {}) {
  const config = readSmtpConfig();
  if (!config) {
    throw new EmailError(
      'SMTP email is not configured. Set SMTP_HOST, SMTP_PORT, and SMTP_FROM in .env.',
      { statusCode: 503, code: 'SMTP_NOT_CONFIGURED' }
    );
  }

  const recipient = validateRecipientEmail(toEmail);
  if (!recipient) {
    throw new EmailError('Customer does not have a valid email address.', {
      statusCode: 400,
      code: 'INVALID_RECIPIENT_EMAIL',
    });
  }

  if (typeof trackUrl !== 'string' || !/^https?:\/\//i.test(trackUrl)) {
    throw new EmailError('A valid tracking URL is required.', { statusCode: 400 });
  }

  const safeCode = String(projectCode || '').replace(/[\r\n]/g, ' ').trim();
  const safeName = String(projectName || '').replace(/[\r\n]/g, ' ').trim();
  const safeCustomer = String(customerName || 'Customer').replace(/[\r\n]/g, ' ').trim();

  const subject = `Project Status Tracker — ${safeCode} (${safeName})`;
  const text = [
    `Hello ${safeCustomer},`,
    '',
    `Your project ${safeCode} (${safeName}) has been registered with Sign Board Lanka.`,
    'You can check your live project status and stage progress anytime using this link or the attached QR code:',
    '',
    trackUrl,
    '',
    'Thank you,',
    'Sign Board Lanka',
  ].join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; max-width: 560px; line-height: 1.5;">
      <p>Hello <strong>${escapeHtml(safeCustomer)}</strong>,</p>
      <p>Your project <strong>${escapeHtml(safeCode)}</strong> (${escapeHtml(safeName)}) is registered with Sign Board Lanka.</p>
      <p>Scan the QR code below or open the link anytime to track your live project status and stage progress:</p>
      ${qrPngBuffer ? '<p style="margin: 16px 0;"><img src="cid:project-status-qr" alt="Project Status QR Code" width="180" height="180" style="border: 1px solid #cbd5e1; padding: 8px; background: #ffffff;"></p>' : ''}
      <p><a href="${escapeHtml(trackUrl)}" style="display: inline-block; padding: 10px 16px; background: #0f172a; color: #ffffff; text-decoration: none; border-radius: 4px; font-weight: 600;">View Live Project Status</a></p>
      <p style="font-size: 12px; color: #475569;">Or copy this link: ${escapeHtml(trackUrl)}</p>
      <p style="font-size: 12px; color: #64748b;">Sign Board Lanka</p>
    </div>
  `;

  const attachments = qrPngBuffer
    ? [
        {
          filename: `project-status-${safeCode.replace(/[^A-Za-z0-9_-]/g, '_') || 'qr'}.png`,
          content: qrPngBuffer,
          cid: 'project-status-qr',
          contentType: 'image/png',
        },
      ]
    : [];

  const transporter = typeof transportFactory === 'function'
    ? transportFactory(config)
    : nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: config.auth,
      });

  let info;
  try {
    info = await transporter.sendMail({
      from: config.from,
      to: recipient,
      subject,
      text,
      html,
      attachments,
    });
  } catch (err) {
    if (err && (err.code === 'EAUTH' || err.responseCode === 535)) {
      throw new EmailError(
        'SMTP authentication failed (535). Check SMTP_USER and SMTP_PASS (for Gmail, use a 16-character App Password).',
        { statusCode: 502, code: 'SMTP_AUTH_FAILED' }
      );
    }
    throw err;
  }

  return {
    messageId: info && info.messageId ? info.messageId : null,
    recipient,
  };
}

async function sendCustomerApprovalLinkEmail({
  toEmail,
  customerName,
  projectCode,
  projectName,
  resourceType,
  versionNumber,
  approvalUrl,
  expiresAt,
  qrPngBuffer,
  transportFactory = null,
} = {}) {
  const config = readSmtpConfig();
  if (!config) {
    throw new EmailError(
      'SMTP email is not configured. Set SMTP_HOST, SMTP_PORT, and SMTP_FROM in .env.',
      { statusCode: 503, code: 'SMTP_NOT_CONFIGURED' }
    );
  }

  const recipient = validateRecipientEmail(toEmail);
  if (!recipient) {
    throw new EmailError('Please enter a valid customer email address.', {
      statusCode: 400,
      code: 'INVALID_RECIPIENT_EMAIL',
    });
  }

  if (typeof approvalUrl !== 'string' || !/^https?:\/\//i.test(approvalUrl)) {
    throw new EmailError('A valid approval URL is required.', { statusCode: 400 });
  }

  const safeCode = String(projectCode || '').replace(/[\r\n]/g, ' ').trim();
  const safeName = String(projectName || '').replace(/[\r\n]/g, ' ').trim();
  const safeCustomer = String(customerName || 'Customer').replace(/[\r\n]/g, ' ').trim();
  const safeResource = String(resourceType || 'PROJECT').replace(/[\r\n]/g, ' ').trim().toUpperCase();
  const label = safeResource === 'PROJECT'
    ? 'Project Documents (Design, Quotation & Invoice)'
    : `${safeResource}${versionNumber ? ` v${versionNumber}` : ''}`;
  const expiryText = expiresAt ? new Date(expiresAt).toLocaleString('en-GB') : null;

  const subject = safeCode
    ? `Customer Approval Required — ${safeCode}${safeName ? ` (${safeName})` : ''}`
    : 'Customer Approval Required — Sign Board Lanka';

  const text = [
    `Hello ${safeCustomer},`,
    '',
    `Please review and submit your approval for ${label}${safeCode ? ` on project ${safeCode}${safeName ? ` (${safeName})` : ''}` : ''}.`,
    'Open the secure link below or scan the attached QR code:',
    '',
    approvalUrl,
    expiryText ? `Link expires: ${expiryText}` : '',
    '',
    'Thank you,',
    'Sign Board Lanka',
  ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === '')).join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; max-width: 560px; line-height: 1.5;">
      <p>Hello <strong>${escapeHtml(safeCustomer)}</strong>,</p>
      <p>Please review and submit your approval for <strong>${escapeHtml(label)}</strong>${safeCode ? ` on project <strong>${escapeHtml(safeCode)}</strong>${safeName ? ` (${escapeHtml(safeName)})` : ''}` : ''}.</p>
      <p>Scan the QR code below or open the secure link to review and respond:</p>
      ${qrPngBuffer ? '<p style="margin: 16px 0;"><img src="cid:customer-approval-qr" alt="Customer Approval QR Code" width="180" height="180" style="border: 1px solid #cbd5e1; padding: 8px; background: #ffffff;"></p>' : ''}
      <p><a href="${escapeHtml(approvalUrl)}" style="display: inline-block; padding: 10px 16px; background: #0f172a; color: #ffffff; text-decoration: none; border-radius: 4px; font-weight: 600;">Review &amp; Approve Now</a></p>
      <p style="font-size: 12px; color: #475569;">Or copy this link: ${escapeHtml(approvalUrl)}</p>
      ${expiryText ? `<p style="font-size: 12px; color: #64748b;">This link expires on: ${escapeHtml(expiryText)}</p>` : ''}
      <p style="font-size: 12px; color: #64748b;">Sign Board Lanka</p>
    </div>
  `;

  const attachments = qrPngBuffer
    ? [
        {
          filename: `customer-approval-${(safeCode || 'qr').replace(/[^A-Za-z0-9_-]/g, '_')}.png`,
          content: qrPngBuffer,
          cid: 'customer-approval-qr',
          contentType: 'image/png',
        },
      ]
    : [];

  const transporter = typeof transportFactory === 'function'
    ? transportFactory(config)
    : nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: config.auth,
      });

  let info;
  try {
    info = await transporter.sendMail({
      from: config.from,
      to: recipient,
      subject,
      text,
      html,
      attachments,
    });
  } catch (err) {
    if (err && (err.code === 'EAUTH' || err.responseCode === 535)) {
      throw new EmailError(
        'SMTP authentication failed (535). Check SMTP_USER and SMTP_PASS (for Gmail, use a 16-character App Password).',
        { statusCode: 502, code: 'SMTP_AUTH_FAILED' }
      );
    }
    throw err;
  }

  return {
    messageId: info && info.messageId ? info.messageId : null,
    recipient,
  };
}

module.exports = {
  EmailError,
  isSmtpConfigured,
  validateRecipientEmail,
  sendProjectStatusQrEmail,
  sendCustomerApprovalLinkEmail,
};
