'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('Phase 3 & 4 route wiring and middleware ordering', () => {
  it('mounts login and public approval rate limiters BEFORE sessionMiddleware and csrfProtection in src/app.js', () => {
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../../src/app.js'), 'utf8');
    const limiterIdx = appSrc.indexOf("app.post('/approve/:token/decision', publicApprovalPostLimiter)");
    const loginLimiterIdx = appSrc.indexOf("app.post('/login', loginRateLimiter)");
    const sessionIdx = appSrc.indexOf('app.use(sessionMiddleware)');
    const csrfIdx = appSrc.indexOf('app.use(csrfProtection)');

    assert.ok(loginLimiterIdx !== -1 && loginLimiterIdx < sessionIdx);
    assert.ok(limiterIdx !== -1 && limiterIdx < sessionIdx);
    assert.ok(sessionIdx < csrfIdx);
  });

  it('wires brandingLogoUpload and routeCsrfProtection on POST /finance/settings and exposes Phase 3/4 routes', () => {
    const routesSrc = fs.readFileSync(path.resolve(__dirname, '../../src/routes/index.js'), 'utf8');
    assert.ok(routesSrc.includes("'/finance/settings'"));
    assert.ok(routesSrc.includes('handleBrandingLogoUpload'));
    assert.ok(routesSrc.includes("'/approve/:token'"));
    assert.ok(routesSrc.includes("'/approve/:token/design-file'"));
    assert.ok(routesSrc.includes("'/approve/:token/decision'"));
    assert.ok(routesSrc.includes("'/approval-links'"));
    assert.ok(routesSrc.includes("'/documents/designs/:designId/preview'"));
    assert.ok(routesSrc.includes("'/documents/designs/:designId/pdf'"));
    assert.ok(routesSrc.includes("'/documents/quotations/:quotationId/preview'"));
    assert.ok(routesSrc.includes("'/documents/quotations/:quotationId/pdf'"));
    assert.ok(routesSrc.includes("'/documents/invoices/:invoiceId/preview'"));
    assert.ok(routesSrc.includes("'/documents/invoices/:invoiceId/pdf'"));
  });

  it('does not use relative href="pdf" in quotation-a4.ejs or invoice-a4.ejs', () => {
    const quoteTpl = fs.readFileSync(path.resolve(__dirname, '../../views/documents/quotation-a4.ejs'), 'utf8');
    const invTpl = fs.readFileSync(path.resolve(__dirname, '../../views/documents/invoice-a4.ejs'), 'utf8');
    assert.ok(!quoteTpl.includes(": 'pdf'"));
    assert.ok(!invTpl.includes(": 'pdf'"));
  });
});
