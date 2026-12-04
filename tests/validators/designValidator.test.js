'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  LIMITS,
  detectDesignFileType,
  validateDesignSubmission,
  validateRevisionReason,
  formatDesignStatusLabel,
} = require('../../src/validators/designValidator');

describe('designValidator', () => {
  describe('detectDesignFileType (magic bytes + extension)', () => {
    it('accepts valid PDF magic bytes with .pdf extension', () => {
      const buf = Buffer.from('%PDF-1.7\n1 0 obj\n', 'ascii');
      assert.deepStrictEqual(detectDesignFileType(buf, 'signage.pdf'), {
        mimeType: 'application/pdf',
        ext: 'pdf',
      });
    });

    it('accepts valid PNG magic bytes with .png extension', () => {
      const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
      assert.deepStrictEqual(detectDesignFileType(buf, 'mockup.PNG'), {
        mimeType: 'image/png',
        ext: 'png',
      });
    });

    it('accepts valid JPEG magic bytes with .jpg or .jpeg extension', () => {
      const buf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      assert.deepStrictEqual(detectDesignFileType(buf, 'photo.jpg'), {
        mimeType: 'image/jpeg',
        ext: 'jpg',
      });
      assert.deepStrictEqual(detectDesignFileType(buf, 'photo.jpeg'), {
        mimeType: 'image/jpeg',
        ext: 'jpg',
      });
    });

    it('accepts valid AI files with PDF or PostScript magic bytes', () => {
      const pdfAi = Buffer.from('%PDF-1.6\n', 'ascii');
      assert.deepStrictEqual(detectDesignFileType(pdfAi, 'vector.ai'), {
        mimeType: 'application/pdf',
        ext: 'ai',
      });

      const psAi = Buffer.from('%!PS-Adobe-3.0\n', 'ascii');
      assert.deepStrictEqual(detectDesignFileType(psAi, 'legacy.ai'), {
        mimeType: 'application/postscript',
        ext: 'ai',
      });
    });

    it('rejects mismatched extension vs magic bytes and unsupported types', () => {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      assert.strictEqual(detectDesignFileType(pngBytes, 'spoofed.pdf'), null);
      assert.strictEqual(detectDesignFileType(Buffer.from('MZ\x90\x00'), 'malware.exe'), null);
      assert.strictEqual(detectDesignFileType(Buffer.from('abc'), 'tiny.pdf'), null);
      assert.strictEqual(detectDesignFileType(null, 'null.pdf'), null);
    });
  });

  describe('validateDesignSubmission', () => {
    it('validates projectId and trims optional designNotes', () => {
      const ok = validateDesignSubmission({ projectId: '12', designNotes: '  Updated LED specs  ' });
      assert.strictEqual(ok.valid, true);
      assert.strictEqual(ok.projectId, 12);
      assert.strictEqual(ok.designNotes, 'Updated LED specs');

      const bad = validateDesignSubmission({ projectId: 'abc', designNotes: 'x'.repeat(LIMITS.MAX_NOTES_LEN + 1) });
      assert.strictEqual(bad.valid, false);
      assert.ok(bad.fieldErrors.projectId);
      assert.ok(bad.fieldErrors.designNotes);
    });
  });

  describe('validateRevisionReason', () => {
    it('requires non-empty revisionReason within limit', () => {
      assert.strictEqual(validateRevisionReason('').valid, false);
      assert.strictEqual(validateRevisionReason('   ').valid, false);
      assert.strictEqual(validateRevisionReason(null).valid, false);
      assert.strictEqual(validateRevisionReason('a'.repeat(LIMITS.MAX_REVISION_REASON_LEN + 1)).valid, false);

      const ok = validateRevisionReason('  Increase font size by 20%  ');
      assert.strictEqual(ok.valid, true);
      assert.strictEqual(ok.value, 'Increase font size by 20%');
    });
  });

  describe('formatDesignStatusLabel', () => {
    it('maps REJECTED to Revision Requested', () => {
      assert.strictEqual(formatDesignStatusLabel('REJECTED'), 'Revision Requested');
      assert.strictEqual(formatDesignStatusLabel('PENDING'), 'Pending Review');
      assert.strictEqual(formatDesignStatusLabel('APPROVED'), 'Approved');
    });
  });
});
