'use strict';

const path = require('path');

const LIMITS = {
  MAX_FILE_SIZE_BYTES: 10 * 1024 * 1024, // 10 MB
  MAX_NOTES_LEN: 2000,
  MAX_REVISION_REASON_LEN: 2000,
  DEFAULT_PAGE_SIZE: 10,
  MAX_PAGE_SIZE: 50,
};

const VALID_APPROVAL_STATUSES = new Set(['PENDING', 'APPROVED', 'REJECTED']);

const ALLOWED_EXTENSIONS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.ai']);

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'application/postscript',
  'application/illustrator',
  'application/octet-stream',
]);

function parsePositiveInteger(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const num = Number(trimmed);
    return num > 0 && Number.isSafeInteger(num) ? num : null;
  }
  return null;
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Inspects file magic bytes and ensures they match the uploaded file extension.
 * Supported formats:
 *   - .pdf : %PDF- (application/pdf)
 *   - .png : 89 50 4E 47 0D 0A 1A 0A (image/png)
 *   - .jpg/.jpeg : FF D8 FF (image/jpeg)
 *   - .ai : %PDF- (application/pdf) or %!PS-Adobe (application/postscript)
 *
 * @param {Buffer} buffer
 * @param {string} originalFilename
 * @returns {{ mimeType: string, ext: string } | null}
 */
function detectDesignFileType(buffer, originalFilename) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return null;
  }

  const ext = path.extname(typeof originalFilename === 'string' ? originalFilename : '').toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return null;
  }

  const isPdf =
    buffer.length >= 5 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d; // %PDF-

  const isPostScript =
    buffer.length >= 10 &&
    buffer.subarray(0, 10).toString('ascii') === '%!PS-Adobe';

  const isPng =
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;

  const isJpeg =
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff;

  if (ext === '.pdf' && isPdf) {
    return { mimeType: 'application/pdf', ext: 'pdf' };
  }
  if (ext === '.png' && isPng) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  if ((ext === '.jpg' || ext === '.jpeg') && isJpeg) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (ext === '.ai') {
    if (isPdf) {
      return { mimeType: 'application/pdf', ext: 'ai' };
    }
    if (isPostScript) {
      return { mimeType: 'application/postscript', ext: 'ai' };
    }
  }

  return null;
}

function validateDesignSubmission({ projectId, designNotes } = {}) {
  const fieldErrors = {};
  const parsedProjectId = parsePositiveInteger(projectId);

  if (!parsedProjectId) {
    fieldErrors.projectId = 'Please select a valid assigned project.';
  }

  let cleanNotes = null;
  if (designNotes !== undefined && designNotes !== null) {
    if (typeof designNotes !== 'string') {
      fieldErrors.designNotes = 'Design notes must be text.';
    } else {
      const trimmed = designNotes.trim();
      if (trimmed.length > LIMITS.MAX_NOTES_LEN) {
        fieldErrors.designNotes = `Design notes must not exceed ${LIMITS.MAX_NOTES_LEN} characters.`;
      } else if (trimmed.length > 0) {
        cleanNotes = trimmed;
      }
    }
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    projectId: parsedProjectId,
    designNotes: cleanNotes,
    fieldErrors,
  };
}

function validateRevisionReason(revisionReason) {
  if (typeof revisionReason !== 'string') {
    return { valid: false, value: null, error: 'Revision reason is required.' };
  }
  const trimmed = revisionReason.trim();
  if (!trimmed) {
    return { valid: false, value: null, error: 'Revision reason is required.' };
  }
  if (trimmed.length > LIMITS.MAX_REVISION_REASON_LEN) {
    return {
      valid: false,
      value: null,
      error: `Revision reason must not exceed ${LIMITS.MAX_REVISION_REASON_LEN} characters.`,
    };
  }
  return { valid: true, value: trimmed, error: null };
}

function formatDesignStatusLabel(status) {
  if (status === 'APPROVED') return 'Approved';
  if (status === 'REJECTED') return 'Revision Requested';
  if (status === 'PENDING') return 'Pending Review';
  return status || 'Unknown';
}

module.exports = {
  LIMITS,
  VALID_APPROVAL_STATUSES,
  ALLOWED_EXTENSIONS,
  ALLOWED_MIME_TYPES,
  parsePositiveInteger,
  cleanString,
  detectDesignFileType,
  validateDesignSubmission,
  validateRevisionReason,
  formatDesignStatusLabel,
};
