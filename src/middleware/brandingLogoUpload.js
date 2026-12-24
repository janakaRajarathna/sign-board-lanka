'use strict';

const path = require('path');
const multer = require('multer');
const {
  MAX_LOGO_SIZE_BYTES,
  ALLOWED_LOGO_EXTENSIONS,
  ALLOWED_LOGO_MIME_TYPES,
} = require('../validators/brandingValidator');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_LOGO_SIZE_BYTES,
    files: 1,
  },
  fileFilter(_req, file, cb) {
    const ext = path.extname(file && file.originalname ? file.originalname : '').toLowerCase();
    const mime = file && typeof file.mimetype === 'string' ? file.mimetype.toLowerCase() : '';

    if (!ALLOWED_LOGO_EXTENSIONS.has(ext) || !ALLOWED_LOGO_MIME_TYPES.has(mime)) {
      const err = new Error('Only PNG and JPG/JPEG logo images are allowed.');
      err.statusCode = 400;
      err.code = 'INVALID_LOGO_FILE_TYPE';
      return cb(err);
    }

    return cb(null, true);
  },
});

function handleBrandingLogoUpload(req, res, next) {
  const runner = upload.single('companyLogo');
  runner(req, res, (err) => {
    if (!err) {
      return next();
    }
    let message = 'Failed to process uploaded logo file.';
    if (err.code === 'LIMIT_FILE_SIZE') {
      message = 'Logo file must not exceed 2 MB.';
    } else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      message = 'Only one logo file may be uploaded.';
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
  handleBrandingLogoUpload,
};
