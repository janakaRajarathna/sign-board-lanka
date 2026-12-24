'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_LOGO_SIZE_BYTES,
  validateLogoFile,
  generateImmutableLogoFilename,
  isSafeStoredLogoFilename,
} = require('../../src/validators/brandingValidator');

const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const VALID_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

describe('brandingValidator', () => {
  it('accepts valid PNG and JPEG logos with SHA-256 digest', () => {
    const pngRes = validateLogoFile({ originalname: 'logo.png', mimetype: 'image/png', buffer: VALID_PNG });
    assert.equal(pngRes.valid, true);
    assert.equal(pngRes.mimeType, 'image/png');
    assert.equal(pngRes.ext, '.png');
    assert.match(pngRes.sha256, /^[0-9a-f]{64}$/);

    const jpgRes = validateLogoFile({ originalname: 'logo.jpg', mimetype: 'image/jpeg', buffer: VALID_JPG });
    assert.equal(jpgRes.valid, true);
    assert.equal(jpgRes.mimeType, 'image/jpeg');
  });

  it('blocks SVG uploads for XSS security', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const res = validateLogoFile({ originalname: 'logo.svg', mimetype: 'image/svg+xml', buffer: svg });
    assert.equal(res.valid, false);
  });

  it('blocks spoofed MIME type / magic bytes mismatch', () => {
    const res = validateLogoFile({ originalname: 'fake.png', mimetype: 'image/png', buffer: VALID_JPG });
    assert.equal(res.valid, false);
  });

  it('blocks oversized logo files', () => {
    const huge = Buffer.alloc(MAX_LOGO_SIZE_BYTES + 1, 0);
    VALID_PNG.copy(huge, 0);
    const res = validateLogoFile({ originalname: 'huge.png', mimetype: 'image/png', buffer: huge });
    assert.equal(res.valid, false);
  });

  it('generates immutable UUID filenames and rejects path traversal', () => {
    const name1 = generateImmutableLogoFilename('.png');
    const name2 = generateImmutableLogoFilename('.png');
    assert.notEqual(name1, name2);
    assert.equal(isSafeStoredLogoFilename(name1), true);
    assert.equal(isSafeStoredLogoFilename('../secret.png'), false);
    assert.equal(isSafeStoredLogoFilename('logo.svg'), false);
  });
});
