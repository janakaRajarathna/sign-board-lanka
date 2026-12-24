'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../config/database');
const {
  parsePositiveInteger,
  parsePositiveBigIntString,
  validateFinanceSettings,
} = require('../validators/financeSettingsValidator');
const {
  validateLogoFile,
  generateImmutableLogoFilename,
} = require('../validators/brandingValidator');
const {
  BRANDING_STORAGE_DIR,
  loadSafeLogoDataUrl,
} = require('./brandingSnapshotService');

const ALLOWED_FINANCE_ROLES = new Set(['OWNER', 'ACCOUNTS']);
const OWNER_ONLY_ROLES = new Set(['OWNER']);
const VALID_DOCUMENT_TYPES = new Set([
  'QUOTATION',
  'INVOICE',
  'CUSTOMER_PAYMENT',
  'EXPENSE',
  'SUPPLIER_BILL',
  'STAFF_PAYMENT',
]);

const DEFAULT_FINANCE_SETTINGS = Object.freeze({
  settingsId: 1,
  isConfigured: false,
  taxEnabled: false,
  taxName: null,
  taxRate: null,
  taxEffectiveFrom: null,
  currencyCode: 'LKR',
  dateFormat: 'DD/MM/YYYY',
  paymentTerms: null,
  paymentMethods: ['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER'],
  companyName: null,
  companyAddress: null,
  companyPhone: null,
  companyEmail: null,
  companyWebsite: null,
  companyTaxId: null,
  companyLogoFilename: null,
  companyLogoMimeType: null,
  companyLogoSha256: null,
  companyLogoDataUrl: null,
  updatedBy: null,
  updatedByName: null,
  updatedAt: null,
});

const DEFAULT_HISTORY_PAGE_SIZE = 10;
const MAX_HISTORY_PAGE_SIZE = 50;
const FINANCE_SETTINGS_LOCK_NS = 4004;
const FINANCE_SETTINGS_LOCK_KEY = 1;
const TRANSACTION_ACTORS = new WeakMap();

class FinanceError extends Error {
  constructor(message, { statusCode = 400, fieldErrors = null, code = null, cause = undefined } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'FinanceError';
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
    this.code = code;
  }
}

function assertAuthorizedActor(userId, role, allowedRoles = ALLOWED_FINANCE_ROLES) {
  const parsedUserId = parsePositiveBigIntString(userId);
  if (!parsedUserId) {
    throw new FinanceError('Unauthorized: valid authenticated user is required.', { statusCode: 401 });
  }
  if (typeof role !== 'string' || !allowedRoles.has(role)) {
    throw new FinanceError('Forbidden: insufficient role for this Finance action.', { statusCode: 403 });
  }
  return parsedUserId;
}

/**
 * Maps PostgreSQL / trigger errors to FinanceError with appropriate HTTP status codes.
 */
function mapFinanceDbError(err, fallbackMessage) {
  if (err instanceof FinanceError) {
    return err;
  }
  if (err && err.name === 'BrandingSnapshotError') {
    return new FinanceError(err.message, {
      statusCode: err.statusCode || 500,
      code: err.code || null,
      cause: err,
    });
  }

  const code = err && typeof err.code === 'string' ? err.code : '';
  if (code === '42501') {
    return new FinanceError('Forbidden: you do not have permission to perform this Finance action.', {
      statusCode: 403,
      code,
      cause: err,
    });
  }
  if (code === '23505') {
    return new FinanceError('A conflicting Finance record already exists.', { statusCode: 409, code, cause: err });
  }
  if (code === '23503') {
    return new FinanceError('Referenced user or Finance record was not found.', { statusCode: 400, code, cause: err });
  }
  if (code === '23514' || code === '22023' || code === '22P02' || code === 'P0001') {
    return new FinanceError(fallbackMessage || 'Finance operation violates validation or workflow rules.', {
      statusCode: 400,
      code,
      cause: err,
    });
  }

  return new FinanceError(fallbackMessage || 'Unable to complete Finance operation.', {
    statusCode: 500,
    code: code || null,
    cause: err,
  });
}

/**
 * Executes a callback inside a PostgreSQL transaction with app.current_user_id set
 * from the trusted authenticated session user ID.
 */
async function withFinanceActorTransaction(userId, fn, fallbackErrorMessage) {
  const actorId = parsePositiveBigIntString(userId);
  if (!actorId) {
    throw new FinanceError('Unauthorized: valid authenticated user is required.', { statusCode: 401 });
  }

  let client = null;
  let txStarted = false;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    txStarted = true;
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [actorId]);
    TRANSACTION_ACTORS.set(client, actorId);
    const result = await fn(client, actorId);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    if (client && txStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (_rollbackErr) {
        // Ignore rollback errors
      }
    }
    throw mapFinanceDbError(err, fallbackErrorMessage);
  } finally {
    if (client) {
      TRANSACTION_ACTORS.delete(client);
      client.release();
    }
  }
}

/**
 * Formats a PostgreSQL DATE value (local-midnight Date from pg or ISO string)
 * as YYYY-MM-DD without UTC conversion shifting the calendar date.
 */
function formatPgDateOnly(value) {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return null;
    }
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    const isoMatch = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
    return isoMatch ? isoMatch[1] : trimmed.slice(0, 10);
  }
  return String(value).slice(0, 10);
}

function mapFinanceSettingsRow(row) {
  if (!row) {
    return {
      ...DEFAULT_FINANCE_SETTINGS,
      paymentMethods: [...DEFAULT_FINANCE_SETTINGS.paymentMethods],
    };
  }

  return {
    settingsId: Number(row.settings_id),
    isConfigured: true,
    taxEnabled: Boolean(row.tax_enabled),
    taxName: row.tax_name || null,
    taxRate: row.tax_rate !== null && row.tax_rate !== undefined ? Number(row.tax_rate) : null,
    taxEffectiveFrom: formatPgDateOnly(row.tax_effective_from),
    currencyCode: row.currency_code || 'LKR',
    dateFormat: row.date_format || 'DD/MM/YYYY',
    paymentTerms: row.payment_terms || null,
    paymentMethods: Array.isArray(row.payment_methods) ? [...row.payment_methods] : [],
    companyName: row.company_name || null,
    companyAddress: row.company_address || null,
    companyPhone: row.company_phone || null,
    companyEmail: row.company_email || null,
    companyWebsite: row.company_website || null,
    companyTaxId: row.company_tax_id || null,
    companyLogoFilename: row.company_logo_filename || null,
    companyLogoMimeType: row.company_logo_mime_type || null,
    companyLogoSha256: row.company_logo_sha256 || null,
    companyLogoDataUrl: loadSafeLogoDataUrl(
      row.company_logo_filename,
      row.company_logo_mime_type,
      row.company_logo_sha256
    ),
    updatedBy: row.updated_by != null ? Number(row.updated_by) : null,
    updatedByName: row.updated_by_name || null,
    updatedAt: row.updated_at || null,
  };
}

function mapSettingHistoryRow(row) {
  return {
    historyId: Number(row.history_id),
    settingsId: Number(row.settings_id),
    taxEnabled: Boolean(row.tax_enabled),
    taxName: row.tax_name || null,
    taxRate: row.tax_rate !== null && row.tax_rate !== undefined ? Number(row.tax_rate) : null,
    taxEffectiveFrom: formatPgDateOnly(row.tax_effective_from),
    currencyCode: row.currency_code,
    dateFormat: row.date_format,
    paymentTerms: row.payment_terms || null,
    paymentMethods: Array.isArray(row.payment_methods) ? [...row.payment_methods] : [],
    changedBy: Number(row.changed_by),
    changedByName: row.changed_by_name || null,
    changedAt: row.changed_at,
  };
}

/**
 * Allocates the next atomic Finance document number using PostgreSQL's
 * public.next_finance_document_number(varchar) within an active transaction.
 */
async function allocateDocumentNumber(client, documentType) {
  if (!client || typeof client.query !== 'function') {
    throw new FinanceError('A database transaction client is required to allocate document numbers.', {
      statusCode: 500,
    });
  }

  const cleanType = typeof documentType === 'string' ? documentType.trim().toUpperCase() : '';
  if (!VALID_DOCUMENT_TYPES.has(cleanType)) {
    throw new FinanceError(`Unknown Finance document type: ${String(documentType)}`, { statusCode: 400 });
  }

  const { rows } = await client.query(
    'SELECT public.next_finance_document_number($1) AS document_number',
    [cleanType]
  );

  if (!rows[0] || !rows[0].document_number) {
    throw new FinanceError('Failed to allocate Finance document number.', { statusCode: 500 });
  }

  return rows[0].document_number;
}

/**
 * Records an append-only audit entry in public.finance_audit_history using an active transaction client.
 */
async function recordFinanceAudit(
  client,
  { entityType, entityId, actionType, oldValues = null, newValues = null, reason = null } = {}
) {
  if (!client || typeof client.query !== 'function') {
    throw new FinanceError('A database transaction client is required to record Finance audit history.', {
      statusCode: 500,
    });
  }

  const actorId = parsePositiveBigIntString(TRANSACTION_ACTORS.get(client));
  if (!actorId) {
    throw new FinanceError('Forbidden: a trusted Finance transaction actor is required to record audit history.', {
      statusCode: 403,
    });
  }

  const cleanEntityType = typeof entityType === 'string' ? entityType.trim() : '';
  const cleanEntityId = entityId !== undefined && entityId !== null ? String(entityId).trim() : '';
  const cleanActionType = typeof actionType === 'string' ? actionType.trim() : '';

  if (!cleanEntityType || !cleanEntityId || !cleanActionType) {
    throw new FinanceError('Valid entityType, entityId, and actionType are required for Finance audit.', {
      statusCode: 400,
    });
  }

  const cleanReason = typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : null;

  const { rows } = await client.query(
    `INSERT INTO public.finance_audit_history (
       entity_type,
       entity_id,
       action_type,
       old_values,
       new_values,
       reason,
       changed_by
     ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)
     RETURNING audit_id, entity_type, entity_id, action_type, old_values, new_values, reason, changed_by, changed_at`,
    [
      cleanEntityType,
      cleanEntityId,
      cleanActionType,
      oldValues !== null && oldValues !== undefined ? JSON.stringify(oldValues) : null,
      newValues !== null && newValues !== undefined ? JSON.stringify(newValues) : null,
      cleanReason,
      actorId,
    ]
  );

  return rows[0];
}

/**
 * Reads current Finance Settings (singleton row id = 1) or returns unconfigured defaults.
 * Allowed for OWNER and ACCOUNTS.
 */
async function getFinanceSettings({ userId, role } = {}) {
  assertAuthorizedActor(userId, role, ALLOWED_FINANCE_ROLES);

  try {
    const { rows } = await db.query(
      `SELECT fs.*,
              u.full_name AS updated_by_name
         FROM public.finance_settings fs
         LEFT JOIN public.users u ON u.user_id = fs.updated_by
        WHERE fs.settings_id = 1`
    );

    return mapFinanceSettingsRow(rows[0]);
  } catch (err) {
    throw mapFinanceDbError(err, 'Unable to load Finance Settings.');
  }
}

/**
 * Lists Finance Settings change snapshots from public.finance_setting_history.
 * Allowed for OWNER and ACCOUNTS.
 */
async function listFinanceSettingHistory({ userId, role, page = 1, pageSize = DEFAULT_HISTORY_PAGE_SIZE } = {}) {
  assertAuthorizedActor(userId, role, ALLOWED_FINANCE_ROLES);

  const parsedPage = parsePositiveInteger(page) || 1;
  let parsedPageSize = parsePositiveInteger(pageSize) || DEFAULT_HISTORY_PAGE_SIZE;
  if (parsedPageSize > MAX_HISTORY_PAGE_SIZE) {
    parsedPageSize = MAX_HISTORY_PAGE_SIZE;
  }

  const countResult = await db.query(
    'SELECT COUNT(*)::int AS total_count FROM public.finance_setting_history'
  );
  const totalCount = Number(countResult.rows[0]?.total_count) || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / parsedPageSize));
  const safePage = Math.min(parsedPage, totalPages);
  const offset = (safePage - 1) * parsedPageSize;

  const { rows } = await db.query(
    `SELECT fsh.history_id,
            fsh.settings_id,
            fsh.tax_enabled,
            fsh.tax_name,
            fsh.tax_rate,
            fsh.tax_effective_from,
            fsh.currency_code,
            fsh.date_format,
            fsh.payment_terms,
            fsh.payment_methods,
            fsh.changed_by,
            u.full_name AS changed_by_name,
            fsh.changed_at
       FROM public.finance_setting_history fsh
       LEFT JOIN public.users u ON u.user_id = fsh.changed_by
      ORDER BY fsh.changed_at DESC, fsh.history_id DESC
      LIMIT $1 OFFSET $2`,
    [parsedPageSize, offset]
  );

  return {
    items: rows.map(mapSettingHistoryRow),
    pagination: {
      page: safePage,
      pageSize: parsedPageSize,
      totalCount,
      totalPages,
    },
  };
}

function buildAuditSnapshot(settings) {
  if (!settings || !settings.isConfigured) {
    return null;
  }
  return {
    taxEnabled: settings.taxEnabled,
    taxName: settings.taxName,
    taxRate: settings.taxRate,
    taxEffectiveFrom: settings.taxEffectiveFrom,
    currencyCode: settings.currencyCode,
    dateFormat: settings.dateFormat,
    paymentTerms: settings.paymentTerms,
    paymentMethods: settings.paymentMethods,
    companyName: settings.companyName || null,
    companyAddress: settings.companyAddress || null,
    companyPhone: settings.companyPhone || null,
    companyEmail: settings.companyEmail || null,
    companyWebsite: settings.companyWebsite || null,
    companyTaxId: settings.companyTaxId || null,
    companyLogoFilename: settings.companyLogoFilename || null,
  };
}

/**
 * Creates or updates Finance Settings (singleton settings_id = 1).
 * Restricted to OWNER. Database trigger guard_finance_settings_write() enforces
 * OWNER-only writes and finance_settings_history_record records setting history automatically.
 */
async function upsertFinanceSettings({ userId, role, payload, logoFile = null } = {}) {
  const actorId = assertAuthorizedActor(userId, role, OWNER_ONLY_ROLES);

  const validation = validateFinanceSettings(payload);
  const fieldErrors = { ...validation.fieldErrors };

  let validatedLogo = null;
  if (logoFile) {
    const logoCheck = validateLogoFile(logoFile);
    if (!logoCheck.valid) {
      fieldErrors.companyLogo = logoCheck.error;
    } else {
      validatedLogo = logoCheck;
    }
  }

  if (!validation.valid || Object.keys(fieldErrors).length > 0) {
    throw new FinanceError('Please fix the validation errors in Finance Settings.', {
      statusCode: 400,
      fieldErrors,
    });
  }

  const clean = validation.value;
  let newLogoDiskPath = null;
  let newLogoFilename = null;

  if (validatedLogo) {
    newLogoFilename = generateImmutableLogoFilename(validatedLogo.ext);
    newLogoDiskPath = path.resolve(BRANDING_STORAGE_DIR, newLogoFilename);
    await fs.promises.mkdir(BRANDING_STORAGE_DIR, { recursive: true });
    await fs.promises.writeFile(newLogoDiskPath, logoFile.buffer, { flag: 'wx' });
  }

  try {
    return await withFinanceActorTransaction(
      actorId,
      async (client) => {
        // Serialize concurrent initial/singleton saves even when finance_settings is empty.
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
          FINANCE_SETTINGS_LOCK_NS,
          FINANCE_SETTINGS_LOCK_KEY,
        ]);

        const existingResult = await client.query(
          `SELECT *
             FROM public.finance_settings
            WHERE settings_id = 1
            FOR UPDATE`
        );

        const previousSettings = existingResult.rows[0] ? mapFinanceSettingsRow(existingResult.rows[0]) : null;
        const actionType = previousSettings ? 'UPDATE' : 'CREATE';

        const logoFilenameToSave = newLogoFilename || (previousSettings ? previousSettings.companyLogoFilename : null);
        const logoMimeToSave = validatedLogo ? validatedLogo.mimeType : (previousSettings ? previousSettings.companyLogoMimeType : null);
        const logoShaToSave = validatedLogo ? validatedLogo.sha256 : (previousSettings ? previousSettings.companyLogoSha256 : null);

        const hasBrandingInput = Boolean(
          clean.companyName ||
          clean.companyAddress ||
          clean.companyPhone ||
          clean.companyEmail ||
          clean.companyWebsite ||
          clean.companyTaxId ||
          logoFilenameToSave
        );

        let upsertResult;
        try {
          upsertResult = await client.query(
            `INSERT INTO public.finance_settings (
               settings_id,
               tax_enabled,
               tax_name,
               tax_rate,
               tax_effective_from,
               currency_code,
               date_format,
               payment_terms,
               payment_methods,
               company_name,
               company_address,
               company_phone,
               company_email,
               company_website,
               company_tax_id,
               company_logo_filename,
               company_logo_mime_type,
               company_logo_sha256,
               updated_by
             ) VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
             ON CONFLICT (settings_id) DO UPDATE
               SET tax_enabled = EXCLUDED.tax_enabled,
                   tax_name = EXCLUDED.tax_name,
                   tax_rate = EXCLUDED.tax_rate,
                   tax_effective_from = EXCLUDED.tax_effective_from,
                   currency_code = EXCLUDED.currency_code,
                   date_format = EXCLUDED.date_format,
                   payment_terms = EXCLUDED.payment_terms,
                   payment_methods = EXCLUDED.payment_methods,
                   company_name = EXCLUDED.company_name,
                   company_address = EXCLUDED.company_address,
                   company_phone = EXCLUDED.company_phone,
                   company_email = EXCLUDED.company_email,
                   company_website = EXCLUDED.company_website,
                   company_tax_id = EXCLUDED.company_tax_id,
                   company_logo_filename = EXCLUDED.company_logo_filename,
                   company_logo_mime_type = EXCLUDED.company_logo_mime_type,
                   company_logo_sha256 = EXCLUDED.company_logo_sha256,
                   updated_by = EXCLUDED.updated_by
             RETURNING *`,
            [
              clean.taxEnabled,
              clean.taxName,
              clean.taxRate,
              clean.taxEffectiveFrom,
              clean.currencyCode,
              clean.dateFormat,
              clean.paymentTerms,
              clean.paymentMethods,
              clean.companyName,
              clean.companyAddress,
              clean.companyPhone,
              clean.companyEmail,
              clean.companyWebsite,
              clean.companyTaxId,
              logoFilenameToSave,
              logoMimeToSave,
              logoShaToSave,
              actorId,
            ]
          );
        } catch (err) {
          // Graceful fallback if Migration 011 has not been applied yet and no branding fields are being saved
          if (err && err.code === '42703' && !hasBrandingInput) {
            upsertResult = await client.query(
              `INSERT INTO public.finance_settings (
                 settings_id,
                 tax_enabled,
                 tax_name,
                 tax_rate,
                 tax_effective_from,
                 currency_code,
                 date_format,
                 payment_terms,
                 payment_methods,
                 updated_by
               ) VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8::text[], $9)
               ON CONFLICT (settings_id) DO UPDATE
                 SET tax_enabled = EXCLUDED.tax_enabled,
                     tax_name = EXCLUDED.tax_name,
                     tax_rate = EXCLUDED.tax_rate,
                     tax_effective_from = EXCLUDED.tax_effective_from,
                     currency_code = EXCLUDED.currency_code,
                     date_format = EXCLUDED.date_format,
                     payment_terms = EXCLUDED.payment_terms,
                     payment_methods = EXCLUDED.payment_methods,
                     updated_by = EXCLUDED.updated_by
               RETURNING settings_id,
                         tax_enabled,
                         tax_name,
                         tax_rate,
                         tax_effective_from,
                         currency_code,
                         date_format,
                         payment_terms,
                         payment_methods,
                         updated_by,
                         updated_at`,
              [
                clean.taxEnabled,
                clean.taxName,
                clean.taxRate,
                clean.taxEffectiveFrom,
                clean.currencyCode,
                clean.dateFormat,
                clean.paymentTerms,
                clean.paymentMethods,
                actorId,
              ]
            );
          } else {
            throw err;
          }
        }

        const savedSettings = mapFinanceSettingsRow(upsertResult.rows[0]);

        await recordFinanceAudit(client, {
          entityType: 'FINANCE_SETTINGS',
          entityId: '1',
          actionType,
          oldValues: buildAuditSnapshot(previousSettings),
          newValues: buildAuditSnapshot(savedSettings),
          reason: clean.reason,
        });

        return savedSettings;
      },
      'Unable to save Finance Settings.'
    );
  } catch (err) {
    if (newLogoDiskPath) {
      await fs.promises.unlink(newLogoDiskPath).catch(() => {});
    }
    throw err;
  }
}

module.exports = {
  ALLOWED_FINANCE_ROLES,
  OWNER_ONLY_ROLES,
  VALID_DOCUMENT_TYPES,
  DEFAULT_FINANCE_SETTINGS,
  FinanceError,
  mapFinanceDbError,
  withFinanceActorTransaction,
  allocateDocumentNumber,
  recordFinanceAudit,
  getFinanceSettings,
  listFinanceSettingHistory,
  upsertFinanceSettings,
};
