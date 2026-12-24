'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  BRANDING_STORAGE_DIR,
  MAX_PG_BIGINT,
  BrandingSnapshotError,
  parsePositiveBigIntId,
  loadSafeLogoDataUrl,
  captureDocumentBrandingSnapshot,
} = require('../../src/services/brandingSnapshotService');

describe('brandingSnapshotService', () => {
  const createdFiles = [];

  afterEach(async () => {
    for (const filePath of createdFiles.splice(0)) {
      await fs.promises.unlink(filePath).catch(() => {});
    }
  });

  it('validates PostgreSQL BIGINT IDs safely without unsafe JS Number coercion', () => {
    assert.equal(parsePositiveBigIntId(42), '42');
    assert.equal(parsePositiveBigIntId('9223372036854775807'), '9223372036854775807');
    assert.equal(parsePositiveBigIntId('9223372036854775808'), null);
    assert.equal(parsePositiveBigIntId(0), null);
    assert.equal(parsePositiveBigIntId(-5), null);
    assert.equal(parsePositiveBigIntId('abc'), null);
    assert.equal(parsePositiveBigIntId(Number.MAX_SAFE_INTEGER + 1), null);
    assert.equal(MAX_PG_BIGINT, 9223372036854775807n);
  });

  it('captures new or existing branding snapshot ID via SECURITY DEFINER RPC inside SAVEPOINT', async () => {
    const queries = [];
    const client = {
      async query(sql, params) {
        queries.push({ sql, params });
        if (sql.includes('capture_document_branding_snapshot')) {
          return { rows: [{ snapshot_id: '9223372036854775807' }] };
        }
        return { rows: [] };
      },
    };

    const snapId = await captureDocumentBrandingSnapshot(client, {
      documentType: 'INVOICE',
      documentId: '12',
    });

    assert.equal(snapId, '9223372036854775807');
    assert.ok(queries.some((q) => q.sql.includes('SAVEPOINT sbl_branding_snapshot')));
    assert.ok(queries.some((q) => q.sql.includes('capture_document_branding_snapshot($1, $2::bigint)')));
    assert.ok(queries.some((q) => q.sql.includes('RELEASE SAVEPOINT sbl_branding_snapshot')));
  });

  it('fails closed and rolls back SAVEPOINT when Migration 011 RPC is missing (42883)', async () => {
    const queries = [];
    const client = {
      async query(sql) {
        queries.push(sql);
        if (sql.includes('capture_document_branding_snapshot')) {
          const err = new Error('function public.capture_document_branding_snapshot does not exist');
          err.code = '42883';
          throw err;
        }
        return { rows: [] };
      },
    };

    await assert.rejects(
      () => captureDocumentBrandingSnapshot(client, { documentType: 'DESIGN', documentId: 7 }),
      (err) => err instanceof BrandingSnapshotError && err.code === '42883'
    );
    assert.ok(queries.some((s) => s.includes('ROLLBACK TO SAVEPOINT sbl_branding_snapshot')));
  });

  it('fails closed when Finance Settings history is missing (23514) or returned snapshot_id is null', async () => {
    const missingHistClient = {
      async query(sql) {
        if (sql.includes('capture_document_branding_snapshot')) {
          const err = new Error('Finance Settings have not been initialized');
          err.code = '23514';
          throw err;
        }
        return { rows: [] };
      },
    };

    await assert.rejects(
      () => captureDocumentBrandingSnapshot(missingHistClient, { documentType: 'QUOTATION', documentId: 5 }),
      (err) => err instanceof BrandingSnapshotError && err.statusCode === 409 && err.code === '23514'
    );

    const nullReturnClient = {
      async query(sql) {
        if (sql.includes('capture_document_branding_snapshot')) {
          return { rows: [{ snapshot_id: null }] };
        }
        return { rows: [] };
      },
    };

    await assert.rejects(
      () => captureDocumentBrandingSnapshot(nullReturnClient, { documentType: 'INVOICE', documentId: 5 }),
      (err) => err instanceof BrandingSnapshotError && err.code === 'MISSING_SNAPSHOT_ID'
    );
  });

  it('rejects invalid or out-of-range document IDs before querying DB', async () => {
    const client = { async query() { throw new Error('Should not query DB'); } };
    await assert.rejects(
      () => captureDocumentBrandingSnapshot(client, { documentType: 'DESIGN', documentId: '9223372036854775808' }),
      (err) => err instanceof BrandingSnapshotError && err.statusCode === 400
    );
    await assert.rejects(
      () => captureDocumentBrandingSnapshot(client, { documentType: 'INVALID', documentId: 1 }),
      (err) => err instanceof BrandingSnapshotError && err.statusCode === 400
    );
  });

  it('verifies logo SHA-256 digest and rejects mismatches or missing files', async () => {
    const filename = `logo-${crypto.randomUUID()}.png`;
    const filePath = path.resolve(BRANDING_STORAGE_DIR, filename);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const validSha = crypto.createHash('sha256').update(pngBytes).digest('hex');

    await fs.promises.mkdir(BRANDING_STORAGE_DIR, { recursive: true });
    await fs.promises.writeFile(filePath, pngBytes);
    createdFiles.push(filePath);

    const okUrl = loadSafeLogoDataUrl(filename, 'image/png', validSha);
    assert.ok(okUrl && okUrl.startsWith('data:image/png;base64,'));

    assert.equal(loadSafeLogoDataUrl(filename, 'image/png', '0'.repeat(64)), null);
    assert.equal(loadSafeLogoDataUrl(`logo-${crypto.randomUUID()}.png`, 'image/png', validSha), null);
    assert.equal(loadSafeLogoDataUrl('../evil.png', 'image/png', validSha), null);
  });
});
