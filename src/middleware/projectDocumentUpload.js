'use strict';

const path = require('path');
const multer = require('multer');

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_EXTENSIONS = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.txt',
]);

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'application/octet-stream',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 1,
  },
  fileFilter(_req, file, cb) {
    const ext = path.extname(file && file.originalname ? file.originalname : '').toLowerCase();
    const mime = file && typeof file.mimetype === 'string' ? file.mimetype.toLowerCase() : '';

    if (!ALLOWED_EXTENSIONS.has(ext) || !ALLOWED_MIME_TYPES.has(mime)) {
      const err = new Error('Allowed file types: PDF, PNG, JPG, JPEG, WebP, DOC, DOCX, XLS, XLSX, TXT.');
      err.statusCode = 400;
      err.code = 'INVALID_DOCUMENT_FILE_TYPE';
      return cb(err);
    }

    return cb(null, true);
  },
});

function handleProjectDocumentUpload(req, res, next) {
  const runner = upload.single('documentFile');

  runner(req, res, (err) => {
    if (!err) return next();

    let message = 'Failed to process uploaded document.';
    if (err.code === 'LIMIT_FILE_SIZE') {
      message = 'Document file must not exceed 10 MB.';
    } else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      message = 'Only one document file may be uploaded at a time.';
    } else if (err.message) {
      message = err.message;
    }

    req.uploadError = message;

    if (typeof req.accepts === 'function' && !req.accepts('html')) {
      return res.status(400).json({ error: message });
    }

    return next();
  });
}

module.exports = {
  MAX_FILE_SIZE_BYTES,
  ALLOWED_EXTENSIONS,
  ALLOWED_MIME_TYPES,
  handleProjectDocumentUpload,
};
