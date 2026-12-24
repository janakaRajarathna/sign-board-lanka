'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const emailService = require('../../src/services/emailService');

describe('emailService (Project Status QR email)', () => {
  const envKeys = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'];
  let savedEnv = {};

  beforeEach(() => {
    savedEnv = {};
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('reports unconfigured SMTP and fails with EmailError(503)', async () => {
    assert.equal(emailService.isSmtpConfigured(), false);
    await assert.rejects(
      () =>
        emailService.sendProjectStatusQrEmail({
          toEmail: 'cust@example.com',
          customerName: 'Test Customer',
          projectCode: 'PRJ-1',
          projectName: 'Sign',
          trackUrl: 'https://erp.example.com/track/1.abc',
        }),
      (err) => err.name === 'EmailError' && err.statusCode === 503 && err.code === 'SMTP_NOT_CONFIGURED'
    );
  });

  it('rejects invalid or header-injected recipient emails with EmailError(400)', async () => {
    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_FROM = 'Sign Board Lanka <no-reply@example.com>';
    assert.equal(emailService.isSmtpConfigured(), true);

    await assert.rejects(
      () =>
        emailService.sendProjectStatusQrEmail({
          toEmail: "bad@example.com\r\nBcc: evil@attacker.com",
          customerName: 'Test',
          projectCode: 'PRJ-1',
          projectName: 'Sign',
          trackUrl: 'https://erp.example.com/track/1.abc',
        }),
      (err) => err.name === 'EmailError' && err.statusCode === 400
    );
  });

  it('sends escaped HTML email with QR PNG attachment and tracking link', async () => {
    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_FROM = 'Sign Board Lanka <no-reply@example.com>';

    let sentMail = null;
    const result = await emailService.sendProjectStatusQrEmail({
      toEmail: 'customer@example.com',
      customerName: '<script>alert(1)</script>',
      projectCode: 'PRJ-2026-009',
      projectName: 'LED Sign & Board',
      trackUrl: 'https://erp.example.com/track/9.abc',
      qrPngBuffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      transportFactory: () => ({
        async sendMail(msg) {
          sentMail = msg;
          return { messageId: '<msg-123@example.com>' };
        },
      }),
    });

    assert.equal(result.recipient, 'customer@example.com');
    assert.equal(result.messageId, '<msg-123@example.com>');
    assert.equal(sentMail.to, 'customer@example.com');
    assert.ok(sentMail.subject.includes('PRJ-2026-009'));
    assert.ok(sentMail.html.includes('https://erp.example.com/track/9.abc'));
    assert.ok(!sentMail.html.includes('<script>'));
    assert.ok(sentMail.html.includes('&lt;script&gt;'));
    assert.equal(sentMail.attachments.length, 1);
    assert.equal(sentMail.attachments[0].cid, 'project-status-qr');
    assert.equal(sentMail.attachments[0].contentType, 'image/png');
  });

  it('strips spaces from Gmail App Password and maps 535 EAUTH to EmailError(502)', async () => {
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_USER = 'owner@gmail.com';
    process.env.SMTP_PASS = 'abcd efgh ijkl mnop';
    process.env.SMTP_FROM = 'Sign Board Lanka <owner@gmail.com>';

    let seenPass = null;
    await assert.rejects(
      () =>
        emailService.sendProjectStatusQrEmail({
          toEmail: 'customer@example.com',
          customerName: 'Test',
          projectCode: 'PRJ-1',
          projectName: 'Sign',
          trackUrl: 'https://erp.example.com/track/1.abc',
          transportFactory: (cfg) => {
            seenPass = cfg.auth.pass;
            return {
              async sendMail() {
                const err = new Error('Invalid login: 535 5.7.0 Invalid credentials');
                err.code = 'EAUTH';
                err.responseCode = 535;
                throw err;
              },
            };
          },
        }),
      (err) => err.name === 'EmailError' && err.statusCode === 502 && err.code === 'SMTP_AUTH_FAILED'
    );

    assert.equal(seenPass, 'abcdefghijklmnop');
  });
});
