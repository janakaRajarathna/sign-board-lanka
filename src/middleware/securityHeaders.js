'use strict';

const helmet = require('helmet');

/**
 * Global Helmet baseline configured to preserve existing internal views
 * while hardening transport, framing, MIME-sniffing, and referrer headers.
 *
 * CSP is disabled at the global layer because existing internal dashboards
 * load inline scripts and Tailwind/font assets; strict zero-third-party CSP
 * is enforced on public approval routes (/approve/*) and document previews.
 */
const baseSecurityHeaders = helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: { policy: 'same-origin' },
  crossOriginResourcePolicy: { policy: 'same-origin' },
  frameguard: { action: 'sameorigin' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  xContentTypeOptions: true,
});

/**
 * Strict security headers for unauthenticated public approval portal routes.
 * - Zero third-party scripts, styles, fonts, images, or frames.
 * - Prevents browser history caching, referrer leakage, and search indexing.
 */
function publicApprovalSecurityHeaders(_req, res, next) {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "frame-src 'self'",
      "object-src 'self'",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'none'",
      "connect-src 'none'",
      "font-src 'self'",
    ].join('; ')
  );
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
}

/**
 * Security headers for /approve/:token/design-file.
 * Allows same-origin iframe embedding on the public design approval page while
 * blocking cross-origin framing and preserving no-store/nosniff/no-referrer/noindex.
 */
function publicDesignFileSecurityHeaders(_req, res, next) {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
      "object-src 'self'",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'none'",
      "connect-src 'none'",
    ].join('; ')
  );
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
}

/**
 * Strict security headers for A4 document previews & PDF downloads.
 */
function documentPreviewSecurityHeaders(_req, res, next) {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'self'",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'none'",
      "font-src 'self'",
      "object-src 'none'",
    ].join('; ')
  );
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
}

module.exports = {
  baseSecurityHeaders,
  publicApprovalSecurityHeaders,
  publicDesignFileSecurityHeaders,
  documentPreviewSecurityHeaders,
};
