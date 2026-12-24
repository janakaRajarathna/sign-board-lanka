'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isSafeStoredLogoFilename } = require('../validators/brandingValidator');

const BRANDING_STORAGE_DIR = path.resolve(__dirname, '..', '..', 'storage', 'branding');
const VALID_DOC_TYPES = new Set(['DESIGN', 'QUOTATION', 'INVOICE']);
const MAX_PG_BIGINT = 9223372036854775807n;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

class BrandingSnapshotError extends Error {
  constructor(message, { statusCode = 500, code = 'BRANDING_SNAPSHOT_ERROR', cause = undefined } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'BrandingSnapshotError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Validates a PostgreSQL positive BIGINT identifier without unsafe Number coercion.
 */
function parsePositiveBigIntId(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value <= 0 || !Number.isSafeInteger(value)) {
      return null;
    }
    return String(value);
  }
  if (typeof value === 'bigint') {
    return value > 0n && value <= MAX_PG_BIGINT ? value.toString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      return null;
    }
    const asBigInt = BigInt(trimmed);
    return asBigInt > 0n && asBigInt <= MAX_PG_BIGINT ? asBigInt.toString() : null;
  }
  return null;
}

/**
 * Safely loads a branding logo from storage/branding as a base64 Data URL.
 * Enforces UUID filename format, PNG/JPEG MIME type, path containment, and
 * SHA-256 integrity verification against the stored digest when provided.
 */
function loadSafeLogoDataUrl(filename, mimeType, expectedSha256 = null) {
  if (!isSafeStoredLogoFilename(filename)) {
    return null;
  }
  if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') {
    return null;
  }
  if (expectedSha256 !== null && expectedSha256 !== undefined) {
    if (typeof expectedSha256 !== 'string' || !SHA256_HEX_PATTERN.test(expectedSha256)) {
      return null;
    }
  }
  const fullPath = path.resolve(BRANDING_STORAGE_DIR, filename);
  if (!fullPath.startsWith(`${BRANDING_STORAGE_DIR}${path.sep}`)) {
    return null;
  }
  try {
    if (!fs.existsSync(fullPath)) {
      return null;
    }
    const buf = fs.readFileSync(fullPath);
    if (expectedSha256 !== null && expectedSha256 !== undefined) {
      const actualSha256 = crypto.createHash('sha256').update(buf).digest('hex');
      if (actualSha256 !== expectedSha256) {
        return null;
      }
    }
    return `data:${mimeType};base64,${buf.toString('base64')}`;
  } catch (_err) {
    return null;
  }
}

/**
 * Captures an immutable per-document branding snapshot inside an active transaction
 * via the SECURITY DEFINER RPC public.capture_document_branding_snapshot(varchar, bigint).
 *
 * Fails closed: throws BrandingSnapshotError if Finance Settings history is missing,
 * Migration 011 is not applied, authorization fails, or no valid snapshot ID is returned.
 * Uses SAVEPOINT so caller errors roll back cleanly without leaving aborted substate.
 */
async function captureDocumentBrandingSnapshot(client, { documentType, documentId } = {}) {
  if (!client || typeof client.query !== 'function') {
    throw new BrandingSnapshotError('A database transaction client is required to capture branding snapshot.', {
      statusCode: 500,
    });
  }
  const cleanType = typeof documentType === 'string' ? documentType.trim().toUpperCase() : '';
  if (!VALID_DOC_TYPES.has(cleanType)) {
    throw new BrandingSnapshotError(`Invalid documentType for branding snapshot: ${String(documentType)}`, {
      statusCode: 400,
    });
  }
  const parsedId = parsePositiveBigIntId(documentId);
  if (!parsedId) {
    throw new BrandingSnapshotError(`Invalid PostgreSQL BIGINT documentId for branding snapshot: ${String(documentId)}`, {
      statusCode: 400,
    });
  }

  let savepointActive = false;
  try {
    await client.query('SAVEPOINT sbl_branding_snapshot');
    savepointActive = true;

    const rpcRes = await client.query(
      `SELECT public.capture_document_branding_snapshot($1, $2::bigint) AS snapshot_id`,
      [cleanType, parsedId]
    );

    const rawSnapshotId = rpcRes?.rows?.[0]?.snapshot_id;
    const validSnapshotId = parsePositiveBigIntId(rawSnapshotId);
    if (!validSnapshotId) {
      throw new BrandingSnapshotError(
        `Branding snapshot capture did not return a valid snapshot ID for ${cleanType} #${parsedId}.`,
        { statusCode: 500, code: 'MISSING_SNAPSHOT_ID' }
      );
    }

    await client.query('RELEASE SAVEPOINT sbl_branding_snapshot');
    return validSnapshotId;
  } catch (err) {
    if (savepointActive) {
      await client.query('ROLLBACK TO SAVEPOINT sbl_branding_snapshot').catch(() => {});
      await client.query('RELEASE SAVEPOINT sbl_branding_snapshot').catch(() => {});
    }
    if (err instanceof BrandingSnapshotError) {
      throw err;
    }
    const pgCode = err && typeof err.code === 'string' ? err.code : '';
    if (pgCode === '42883' || pgCode === '42P01' || pgCode === '42703') {
      throw new BrandingSnapshotError(
        'Document branding snapshot schema (Migration 011) is missing or incomplete.',
        { statusCode: 500, code: pgCode, cause: err }
      );
    }
    if (pgCode === '23514') {
      throw new BrandingSnapshotError(
        err.message || 'Finance Settings must be initialized before issuing documents.',
        { statusCode: 409, code: pgCode, cause: err }
      );
    }
    if (pgCode === '42501') {
      throw new BrandingSnapshotError(err.message || 'Forbidden: cannot capture document branding snapshot.', {
        statusCode: 403,
        code: pgCode,
        cause: err,
      });
    }
    throw new BrandingSnapshotError(
      err?.message || 'Unable to capture document branding snapshot.',
      { statusCode: 500, code: pgCode || 'SNAPSHOT_FAILED', cause: err }
    );
  }
}

module.exports = {
  BRANDING_STORAGE_DIR,
  MAX_PG_BIGINT,
  BrandingSnapshotError,
  parsePositiveBigIntId,
  loadSafeLogoDataUrl,
  captureDocumentBrandingSnapshot,
};
