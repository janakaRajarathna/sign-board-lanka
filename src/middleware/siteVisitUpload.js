'use strict';

const path = require('path');
const multer = require('multer');
const {
  LIMITS,
  ALLOWED_PHOTO_MIME_TYPES,
  ALLOWED_PHOTO_EXTENSIONS,
} = require('../validators/siteVisitValidator');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: LIMITS.MAX_PHOTO_SIZE_BYTES,
    files: LIMITS.MAX_PHOTOS,
  },
  fileFilter(_req, file, cb) {
    const ext = path.extname(file && file.originalname ? file.originalname : '').toLowerCase();
    const mime = file && typeof file.mimetype === 'string' ? file.mimetype.toLowerCase() : '';

    if (!ALLOWED_PHOTO_EXTENSIONS.has(ext) || !ALLOWED_PHOTO_MIME_TYPES.has(mime)) {
      const err = new Error('Only JPG, JPEG, PNG, and WebP images are allowed.');
      err.statusCode = 400;
      err.code = 'INVALID_PHOTO_TYPE';
      return cb(err);
    }

    return cb(null, true);
  },
});

/**
 * Express middleware wrapping multer.array('photos', 5) with clean 400 error handling.
 */
function handleSiteVisitPhotoUpload(req, res, next) {
  const runner = upload.array('photos', LIMITS.MAX_PHOTOS);

  runner(req, res, (err) => {
    if (!err) {
      return next();
    }

    let message = 'Failed to process uploaded photos.';
    if (err.code === 'LIMIT_FILE_SIZE') {
      message = 'Each photo must not exceed 5 MB.';
    } else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      message = 'A maximum of 5 photos can be uploaded per visit.';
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
  handleSiteVisitPhotoUpload,
};
