'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  generateQrSvg,
  generateQrPngBuffer,
  generateQrDataUrl,
} = require('../../src/services/qrService');

describe('qrService', () => {
  const sampleUrl = `http://localhost:3000/approve/${'a'.repeat(64)}`;

  it('generates SVG, PNG Buffer, and Data URL for valid http/https URLs', async () => {
    const svg = await generateQrSvg(sampleUrl);
    assert.ok(svg.includes('<svg'));

    const png = await generateQrPngBuffer(sampleUrl);
    assert.ok(Buffer.isBuffer(png));
    assert.equal(png.subarray(0, 4).toString('hex'), '89504e47');

    const dataUrl = await generateQrDataUrl(sampleUrl);
    assert.ok(dataUrl.startsWith('data:image/png;base64,'));
  });

  it('rejects non-http(s) URLs such as javascript:', async () => {
    await assert.rejects(() => generateQrSvg('javascript:alert(1)'));
    await assert.rejects(() => generateQrPngBuffer(''));
  });
});
