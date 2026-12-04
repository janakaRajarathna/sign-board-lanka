'use strict';

const path = require('path');
const multer = require('multer');
const {
  LIMITS,
  ALLOWED_EXTENSIONS,
  ALLOWED_MIME_TYPES,
} = require('../validators/designValidator');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: LIMITS.MAX_FILE_SIZE_BYTES,
    files: 1,
  },
  fileFilter(_req, file, cb) {
    const ext = path.extname(file && file.originalname ? file.originalname : '').toLowerCase();
    const mime = file && typeof file.mimetype === 'string' ? file.mimetype.toLowerCase() : '';

    if (!ALLOWED_EXTENSIONS.has(ext) || !ALLOWED_MIME_TYPES.has(mime)) {
      const err = new Error('Only PDF, PNG, JPG, JPEG, and AI design files are allowed.');
      err.statusCode = 400;
      err.code = 'INVALID_DESIGN_FILE_TYPE';
      return cb(err);
    }

    return cb(null, true);
  },
});

/**
 * Express middleware wrapping multer.single('designFile') with clean 400 error handling.
 */
function handleDesignUpload(req, res, next) {
  const runner = upload.single('designFile');

  runner(req, res, (err) => {
    if (!err) {
      return next();
    }

    let message = 'Failed to process uploaded design file.';
    if (err.code === 'LIMIT_FILE_SIZE') {
      message = 'Design file must not exceed 10 MB.';
    } else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      message = 'Only one design file may be uploaded per submission.';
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
  handleDesignUpload,
};
