'use strict';

const crypto = require('crypto');
const path = require('path');

const MAX_LOGO_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
const ALLOWED_LOGO_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg']);
const ALLOWED_LOGO_MIME_TYPES = new Set(['image/png', 'image/jpeg']);
const STORED_LOGO_PATTERN = /^logo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg)$/;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

function detectLogoMimeFromMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
    return null;
  }
  if (buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return { mimeType: 'image/png', ext: '.png' };
  }
  if (buffer.subarray(0, 3).equals(JPEG_MAGIC)) {
    return { mimeType: 'image/jpeg', ext: '.jpg' };
  }
  return null;
}

/**
 * Validates an uploaded company logo strictly by size, extension, MIME, and magic bytes.
 * Returns normalized metadata and SHA-256 checksum for immutable storage.
 */
function validateLogoFile(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    return { valid: false, error: 'Logo file is required and must not be empty.' };
  }

  if (file.buffer.length > MAX_LOGO_SIZE_BYTES) {
    return { valid: false, error: 'Logo file must not exceed 2 MB.' };
  }

  const ext = path.extname(file.originalname || '').toLowerCase();
  const mime = typeof file.mimetype === 'string' ? file.mimetype.toLowerCase() : '';

  if (!ALLOWED_LOGO_EXTENSIONS.has(ext) || !ALLOWED_LOGO_MIME_TYPES.has(mime)) {
    return { valid: false, error: 'Only PNG and JPG/JPEG logo images are allowed. SVG is blocked for security.' };
  }

  const detected = detectLogoMimeFromMagicBytes(file.buffer);
  if (!detected) {
    return { valid: false, error: 'Uploaded file does not match a valid PNG or JPEG image header.' };
  }

  if (detected.mimeType !== mime) {
    return { valid: false, error: 'Uploaded logo MIME type does not match its file contents.' };
  }

  const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');

  return {
    valid: true,
    ext: detected.ext,
    mimeType: detected.mimeType,
    size: file.buffer.length,
    sha256,
  };
}

function generateImmutableLogoFilename(ext) {
  const safeExt = ext === '.png' ? '.png' : '.jpg';
  return `logo-${crypto.randomUUID()}${safeExt}`;
}

function isSafeStoredLogoFilename(filename) {
  return typeof filename === 'string' && STORED_LOGO_PATTERN.test(filename);
}

module.exports = {
  MAX_LOGO_SIZE_BYTES,
  ALLOWED_LOGO_EXTENSIONS,
  ALLOWED_LOGO_MIME_TYPES,
  STORED_LOGO_PATTERN,
  detectLogoMimeFromMagicBytes,
  validateLogoFile,
  generateImmutableLogoFilename,
  isSafeStoredLogoFilename,
};
