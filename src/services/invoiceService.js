'use strict';

const financeFoundationService = require('./financeFoundationService');
const { captureDocumentBrandingSnapshot } = require('./brandingSnapshotService');
const {
  parsePositiveInteger,
  parseScaledDecimal,
  formatScaledDecimal,
} = require('../validators/paymentValidator');
const { todayColomboIso } = require('../validators/quotationValidator');

const { FinanceError } = financeFoundationService;

const ALLOWED_INVOICE_ROLES = Object.freeze(['OWNER', 'ACCOUNTS']);
const MAX_TOTAL_SCALED = 99999999999999n; // NUMERIC(14,2)

function isAuthorizedInvoiceRole(role) {
  return role === 'OWNER' || role === 'ACCOUNTS';
}

function assertAuthorizedInvoiceActor(userId, userRole) {
  const actorId = parsePositiveInteger(userId);
  if (!actorId) {
    throw new FinanceError('Unauthorized: valid authenticated user is required.', {
      statusCode: 401,
    });
  }
  if (!isAuthorizedInvoiceRole(userRole)) {
    throw new FinanceError('Forbidden: only OWNER or ACCOUNTS may create invoices.', {
      statusCode: 403,
    });
  }
  return actorId;
}

function formatMoney(value) {
  if (value === null || value === undefined) {
    return null;
  }
  const scaled = parseScaledDecimal(value, { allowZero: true, maxScaled: MAX_TOTAL_SCALED });
  return scaled !== null ? formatScaledDecimal(scaled) : String(value);
}

function mapInvoiceRow(row) {
  const totalScaled = parseScaledDecimal(row.total_amount, {
    allowZero: true,
    maxScaled: MAX_TOTAL_SCALED,
  });
  const balanceScaled = parseScaledDecimal(row.balance_amount, {
    allowZero: true,
    maxScaled: MAX_TOTAL_SCALED,
  });
  const amountPaidScaled = totalScaled !== null && balanceScaled !== null
    ? totalScaled - balanceScaled
    : null;

  return {
    invoiceId: Number(row.invoice_id),
    projectId: Number(row.project_id),
    quotationId: row.quotation_id !== null && row.quotation_id !== undefined ? Number(row.quotation_id) : null,
    invoiceNumber: row.invoice_number,
    invoiceDate: row.invoice_date || null,
    invoiceStatus: row.invoice_status || null,
    currencyCode: row.currency_code || null,
    taxEnabled: row.tax_enabled !== null && row.tax_enabled !== undefined ? Boolean(row.tax_enabled) : null,
    taxName: row.tax_name || null,
    taxRate: row.tax_rate !== null && row.tax_rate !== undefined ? Number(row.tax_rate) : null,
    subtotal: formatMoney(row.subtotal),
    taxAmount: formatMoney(row.tax_amount),
    totalAmount: formatMoney(row.total_amount),
    advancePaid: formatMoney(row.advance_paid),
    amountPaid: amountPaidScaled !== null ? formatScaledDecimal(amountPaidScaled) : formatMoney(row.advance_paid),
    balanceAmount: formatMoney(row.balance_amount),
    issuedBy: row.issued_by !== null && row.issued_by !== undefined ? Number(row.issued_by) : null,
    issuedAt: row.issued_at || null,
    createdAt: row.created_at || null,
  };
}

/**
 * Creates the single final invoice for an ACTIVE project.
 * Only OWNER and ACCOUNTS are authorized.
 * Database trigger guard_invoice_insert() atomically reconciles pre-invoice payments
 * into advance_paid and balance_amount on INSERT.
 */
async function createFinalInvoice({ userId, userRole, projectId } = {}) {
  const actorId = assertAuthorizedInvoiceActor(userId, userRole);

  const parsedProjectId = parsePositiveInteger(projectId);
  if (!parsedProjectId) {
    throw new FinanceError('Please select a valid project.', {
      statusCode: 400,
      fieldErrors: { projectId: 'Please select a valid project.' },
    });
  }

  return financeFoundationService.withFinanceActorTransaction(
    actorId,
    async (client, trustedActorId) => {
      // 1. Lock the project row first (FOR UPDATE)
      const projectRes = await client.query(
        `SELECT project_id, project_status
           FROM public.projects
          WHERE project_id = $1
          FOR UPDATE`,
        [parsedProjectId]
      );
      const project = projectRes.rows[0];
      if (!project) {
        throw new FinanceError('Project not found.', { statusCode: 404 });
      }
      if (project.project_status !== 'ACTIVE') {
        throw new FinanceError(`Cannot issue invoice for a ${project.project_status} project.`, {
          statusCode: 409,
        });
      }

      // 2. Lock and retrieve the ACCEPTED quotation
      const quotationRes = await client.query(
        `SELECT quotation_id,
                project_id,
                quotation_status,
                currency_code,
                tax_enabled,
                tax_name,
                tax_rate,
                subtotal,
                tax_amount,
                total_amount
           FROM public.quotations
          WHERE project_id = $1
            AND quotation_status = 'ACCEPTED'
          FOR UPDATE`,
        [parsedProjectId]
      );
      const acceptedQuotation = quotationRes.rows[0];
      if (!acceptedQuotation) {
        throw new FinanceError('Cannot create invoice: project has no ACCEPTED quotation.', {
          statusCode: 409,
        });
      }

      // 3. Lock and verify installation records (exclude CANCELLED; require >= 1 COMPLETED & OWNER-verified)
      const installationsRes = await client.query(
        `SELECT installation_id,
                installation_status,
                verified_by,
                verified_at
           FROM public.installations
          WHERE project_id = $1
          FOR UPDATE`,
        [parsedProjectId]
      );
      const installations = installationsRes.rows || [];
      const activeInstallations = installations.filter(
        (inst) => inst.installation_status !== 'CANCELLED'
      );

      if (activeInstallations.length === 0) {
        throw new FinanceError(
          'Cannot issue final invoice: at least one completed and OWNER-verified installation is required.',
          { statusCode: 409 }
        );
      }

      const hasIncomplete = activeInstallations.some(
        (inst) => inst.installation_status !== 'COMPLETED'
      );
      if (hasIncomplete) {
        throw new FinanceError(
          'Cannot issue final invoice: all non-cancelled installations must be completed.',
          { statusCode: 409 }
        );
      }

      const hasUnverified = activeInstallations.some(
        (inst) => !inst.verified_by || !inst.verified_at
      );
      if (hasUnverified) {
        throw new FinanceError(
          'Cannot issue final invoice: all completed installations must be OWNER-verified.',
          { statusCode: 409 }
        );
      }

      // 4. Confirm no invoice already exists for this project
      const existingInvoiceRes = await client.query(
        `SELECT invoice_id, invoice_number
           FROM public.invoices
          WHERE project_id = $1
          FOR UPDATE`,
        [parsedProjectId]
      );
      if (existingInvoiceRes.rows.length > 0) {
        throw new FinanceError('A final invoice already exists for this project.', {
          statusCode: 409,
        });
      }

      // 5. Validate quotation commercial/tax snapshot & currency (never infer from NULL or override with Finance Settings)
      if (typeof acceptedQuotation.tax_enabled !== 'boolean') {
        throw new FinanceError(
          'Cannot create invoice: accepted quotation is missing explicit tax_enabled metadata.',
          { statusCode: 409 }
        );
      }

      const taxEnabled = acceptedQuotation.tax_enabled;
      let taxName = null;
      let insertTaxRate = 0;

      if (taxEnabled) {
        if (typeof acceptedQuotation.tax_name !== 'string' || acceptedQuotation.tax_name.trim().length === 0) {
          throw new FinanceError(
            'Cannot create invoice: tax-enabled accepted quotation is missing tax_name.',
            { statusCode: 409 }
          );
        }
        taxName = acceptedQuotation.tax_name.trim();

        if (acceptedQuotation.tax_rate === null || acceptedQuotation.tax_rate === undefined || acceptedQuotation.tax_rate === '') {
          throw new FinanceError(
            'Cannot create invoice: tax-enabled accepted quotation is missing tax_rate.',
            { statusCode: 409 }
          );
        }
        const parsedTaxRate = Number(acceptedQuotation.tax_rate);
        if (!Number.isFinite(parsedTaxRate) || parsedTaxRate < 0 || parsedTaxRate > 100) {
          throw new FinanceError(
            'Cannot create invoice: accepted quotation has an invalid tax_rate.',
            { statusCode: 409 }
          );
        }
        insertTaxRate = acceptedQuotation.tax_rate;
      } else {
        if (acceptedQuotation.tax_rate !== null && acceptedQuotation.tax_rate !== undefined && acceptedQuotation.tax_rate !== '') {
          const parsedTaxRate = Number(acceptedQuotation.tax_rate);
          if (!Number.isFinite(parsedTaxRate) || parsedTaxRate !== 0) {
            throw new FinanceError(
              'Cannot create invoice: tax-disabled accepted quotation has a non-zero tax_rate.',
              { statusCode: 409 }
            );
          }
        }
        taxName = typeof acceptedQuotation.tax_name === 'string' && acceptedQuotation.tax_name.trim().length > 0
          ? acceptedQuotation.tax_name.trim()
          : null;
        insertTaxRate = 0;
      }

      const subtotalScaled = parseScaledDecimal(acceptedQuotation.subtotal, {
        allowZero: true,
        maxScaled: MAX_TOTAL_SCALED,
      });
      const taxAmountScaled = parseScaledDecimal(acceptedQuotation.tax_amount, {
        allowZero: true,
        maxScaled: MAX_TOTAL_SCALED,
      });
      const totalAmountScaled = parseScaledDecimal(acceptedQuotation.total_amount, {
        allowZero: true,
        maxScaled: MAX_TOTAL_SCALED,
      });

      if (subtotalScaled === null || taxAmountScaled === null || totalAmountScaled === null) {
        throw new FinanceError(
          'Cannot create invoice: accepted quotation commercial amounts are invalid.',
          { statusCode: 409 }
        );
      }

      if (!taxEnabled && taxAmountScaled !== 0n) {
        throw new FinanceError(
          'Cannot create invoice: tax-disabled accepted quotation has a non-zero tax_amount.',
          { statusCode: 409 }
        );
      }

      if (subtotalScaled + taxAmountScaled !== totalAmountScaled) {
        throw new FinanceError(
          'Cannot create invoice: accepted quotation subtotal, tax_amount, and total_amount are inconsistent.',
          { statusCode: 409 }
        );
      }

      const rawCurrency = acceptedQuotation.currency_code;
      if (typeof rawCurrency !== 'string' || !/^[A-Z]{3}$/.test(rawCurrency.trim().toUpperCase())) {
        throw new FinanceError(
          'Cannot create invoice: accepted quotation is missing a valid 3-letter currency_code.',
          { statusCode: 409 }
        );
      }
      const currencyCode = rawCurrency.trim().toUpperCase();

      // 6. Verify effective pre-invoice payments do not exceed invoice total before allocating number
      const effectivePaidRes = await client.query(
        'SELECT public.get_project_effective_paid_total($1) AS effective_paid_total',
        [parsedProjectId]
      );
      const effectivePaidRaw = effectivePaidRes.rows[0]?.effective_paid_total;
      const effectivePaidScaled = parseScaledDecimal(effectivePaidRaw, {
        allowZero: true,
        maxScaled: MAX_TOTAL_SCALED,
      });
      if (effectivePaidScaled === null) {
        throw new FinanceError(
          'Unable to verify effective paid total for invoice reconciliation.',
          { statusCode: 409 }
        );
      }
      if (effectivePaidScaled > totalAmountScaled) {
        throw new FinanceError(
          'Invoice total cannot be less than effective payments already received.',
          { statusCode: 409 }
        );
      }

      // 7. Allocate INVOICE document number (SBL-INV-*)
      const invoiceNumber = await financeFoundationService.allocateDocumentNumber(
        client,
        'INVOICE'
      );

      // 8. Insert invoice; guard_invoice_insert() atomically reconciles advance_paid & balance_amount
      const invoiceDate = todayColomboIso();

      const insertRes = await client.query(
        `INSERT INTO public.invoices (
           project_id,
           quotation_id,
           invoice_number,
           invoice_date,
           subtotal,
           tax_rate,
           tax_amount,
           total_amount,
           issued_by,
           currency_code,
           tax_enabled,
           tax_name
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING invoice_id,
                   project_id,
                   quotation_id,
                   invoice_number,
                   invoice_date,
                   subtotal,
                   tax_rate,
                   tax_amount,
                   total_amount,
                   advance_paid,
                   balance_amount,
                   issued_by,
                   currency_code,
                   tax_enabled,
                   tax_name,
                   issued_at,
                   invoice_status,
                   created_at`,
        [
          parsedProjectId,
          Number(acceptedQuotation.quotation_id),
          invoiceNumber,
          invoiceDate,
          formatScaledDecimal(subtotalScaled),
          insertTaxRate,
          formatScaledDecimal(taxAmountScaled),
          formatScaledDecimal(totalAmountScaled),
          trustedActorId,
          currencyCode,
          taxEnabled,
          taxName,
        ]
      );

      const mapped = mapInvoiceRow(insertRes.rows[0]);

      // 9. Record finance audit in the same transaction (no audit trigger exists on public.invoices)
      await financeFoundationService.recordFinanceAudit(client, {
        entityType: 'INVOICE',
        entityId: String(mapped.invoiceId),
        actionType: 'CREATE',
        newValues: {
          invoiceId: mapped.invoiceId,
          projectId: mapped.projectId,
          quotationId: mapped.quotationId,
          invoiceNumber: mapped.invoiceNumber,
          invoiceStatus: mapped.invoiceStatus,
          currencyCode: mapped.currencyCode,
          subtotal: mapped.subtotal,
          taxAmount: mapped.taxAmount,
          totalAmount: mapped.totalAmount,
          advancePaid: mapped.advancePaid,
          balanceAmount: mapped.balanceAmount,
          issuedBy: mapped.issuedBy,
        },
      });

      await captureDocumentBrandingSnapshot(client, {
        documentType: 'INVOICE',
        documentId: String(mapped.invoiceId),
      });

      return mapped;
    },
    'Unable to create final invoice.'
  );
}

module.exports = {
  ALLOWED_INVOICE_ROLES,
  FinanceError,
  createFinalInvoice,
  mapInvoiceRow,
};
