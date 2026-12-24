'use strict';

const QRCode = require('qrcode');

const DEFAULT_QR_OPTIONS = {
  errorCorrectionLevel: 'M',
  margin: 2,
  width: 280,
  color: {
    dark: '#0f172a',
    light: '#ffffff',
  },
};

function assertValidUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new Error('Approval URL is required to generate a QR code.');
  }
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Approval URL must use http or https protocol.');
  }
  return parsed.toString();
}

/**
 * Generates an inline SVG QR code string.
 */
async function generateQrSvg(url, options = {}) {
  const safeUrl = assertValidUrl(url);
  return QRCode.toString(safeUrl, {
    ...DEFAULT_QR_OPTIONS,
    ...options,
    type: 'svg',
  });
}

/**
 * Generates a PNG Buffer for QR code download.
 */
async function generateQrPngBuffer(url, options = {}) {
  const safeUrl = assertValidUrl(url);
  return QRCode.toBuffer(safeUrl, {
    ...DEFAULT_QR_OPTIONS,
    ...options,
    type: 'png',
  });
}

/**
 * Generates a base64 PNG data URL for immediate one-time display.
 */
async function generateQrDataUrl(url, options = {}) {
  const safeUrl = assertValidUrl(url);
  return QRCode.toDataURL(safeUrl, {
    ...DEFAULT_QR_OPTIONS,
    ...options,
  });
}

module.exports = {
  generateQrSvg,
  generateQrPngBuffer,
  generateQrDataUrl,
};
