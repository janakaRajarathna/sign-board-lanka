'use strict';

const financeFoundationService = require('./financeFoundationService');
const {
  parsePositiveBigIntString,
  parseScaledDecimal,
  formatScaledDecimal,
  validateRecordPaymentInput,
} = require('../validators/paymentValidator');

const { FinanceError } = financeFoundationService;

const ALLOWED_PAYMENT_ROLES = Object.freeze(['OWNER', 'ACCOUNTS']);
const MAX_TOTAL_SCALED = 99999999999999n; // NUMERIC(14,2)
const STAGE_ADVANCE_PAYMENT_ORDER = 5;
const STAGE_PRODUCTION_ORDER = 6;
const STAGE_FINAL_PAYMENT_ORDER = 8;

function computeRequiredAdvanceScaled(quotationTotalScaled) {
  return (quotationTotalScaled * 30n + 50n) / 100n;
}

function isAuthorizedPaymentRole(role) {
  return role === 'OWNER' || role === 'ACCOUNTS';
}

function assertAuthorizedPaymentActor(userId, userRole) {
  const actorId = parsePositiveBigIntString(userId);
  if (!actorId) {
    throw new FinanceError('Unauthorized: valid authenticated user is required.', {
      statusCode: 401,
    });
  }
  if (!isAuthorizedPaymentRole(userRole)) {
    throw new FinanceError('Forbidden: only OWNER or ACCOUNTS may record payments.', {
      statusCode: 403,
    });
  }
  return actorId;
}

function requireExactBigIntString(value, fieldName = 'identifier') {
  const parsed = parsePositiveBigIntString(value);
  if (!parsed) {
    throw new FinanceError(`Invalid ${fieldName}: must be a valid positive PostgreSQL BIGINT.`, {
      statusCode: 400,
    });
  }
  return parsed;
}

function mapPaymentRow(row, { idempotentReplay = false } = {}) {
  const amountScaled = parseScaledDecimal(row.amount, {
    allowZero: true,
    maxScaled: MAX_TOTAL_SCALED,
  });

  return {
    paymentId: requireExactBigIntString(row.payment_id, 'payment_id'),
    projectId: requireExactBigIntString(row.project_id, 'project_id'),
    invoiceId: row.invoice_id !== null && row.invoice_id !== undefined
      ? requireExactBigIntString(row.invoice_id, 'invoice_id')
      : null,
    paymentNumber: row.payment_number || null,
    paymentType: row.payment_type,
    amount: amountScaled !== null ? formatScaledDecimal(amountScaled) : String(row.amount),
    paymentMethod: row.payment_method,
    paymentDate: row.payment_date || null,
    referenceNumber: row.reference_number || null,
    receivedBy: requireExactBigIntString(row.received_by, 'received_by'),
    notes: row.payment_notes || null,
    idempotencyKey: row.idempotency_key || null,
    currencyCode: row.currency_code || null,
    createdAt: row.created_at || null,
    idempotentReplay,
  };
}

function normalizeTimestampMs(value) {
  if (value === null || value === undefined || value === '') {
    return NaN;
  }
  const dt = value instanceof Date ? value : new Date(value);
  const ms = dt.getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

function isSamePaymentPayload(existingRow, cleanInput) {
  if (!existingRow) {
    return false;
  }

  const existingAmountScaled = parseScaledDecimal(existingRow.amount, {
    allowZero: true,
    maxScaled: MAX_TOTAL_SCALED,
  });
  if (existingAmountScaled === null || existingAmountScaled !== cleanInput.amountScaled) {
    return false;
  }

  if (existingRow.payment_type !== cleanInput.paymentType) {
    return false;
  }

  if (existingRow.payment_method !== cleanInput.paymentMethod) {
    return false;
  }

  const existingRef = typeof existingRow.reference_number === 'string' && existingRow.reference_number.trim() !== ''
    ? existingRow.reference_number.trim()
    : null;
  if (existingRef !== cleanInput.referenceNumber) {
    return false;
  }

  const existingNotes = typeof existingRow.payment_notes === 'string' && existingRow.payment_notes.trim() !== ''
    ? existingRow.payment_notes.trim()
    : null;
  if (existingNotes !== cleanInput.notes) {
    return false;
  }

  // If paymentDate was omitted on this request, do not treat DB-generated timestamp as a mismatch.
  if (cleanInput.paymentDate !== null) {
    const existingMs = normalizeTimestampMs(existingRow.payment_date);
    const incomingMs = normalizeTimestampMs(cleanInput.paymentDate);
    if (!Number.isFinite(existingMs) || !Number.isFinite(incomingMs) || existingMs !== incomingMs) {
      return false;
    }
  }

  return true;
}

async function findExistingIdempotentPayment(client, projectId, idempotencyKey) {
  const { rows } = await client.query(
    `SELECT payment_id,
            project_id,
            invoice_id,
            payment_number,
            payment_type,
            amount,
            payment_method,
            payment_date,
            reference_number,
            received_by,
            payment_notes,
            idempotency_key,
            currency_code,
            created_at
       FROM public.payments
      WHERE project_id = $1
        AND idempotency_key = $2::uuid`,
    [projectId, idempotencyKey]
  );
  return rows[0] || null;
}

/**
 * Records a customer payment (ADVANCE or FINAL) for an active project.
 * Only OWNER and ACCOUNTS are authorized.
 */
async function createPayment({
  userId,
  userRole,
  projectId,
  paymentType,
  amount,
  paymentMethod,
  paymentDate,
  referenceNumber,
  notes,
  idempotencyKey,
} = {}) {
  const actorId = assertAuthorizedPaymentActor(userId, userRole);

  const validation = validateRecordPaymentInput({
    projectId,
    amount,
    paymentType,
    paymentMethod,
    paymentDate,
    referenceNumber,
    notes,
    idempotencyKey,
  });

  if (!validation.valid) {
    throw new FinanceError('Please fix the validation errors in the payment details.', {
      statusCode: 400,
      fieldErrors: validation.fieldErrors,
    });
  }

  const clean = validation.value;

  return financeFoundationService.withFinanceActorTransaction(
    actorId,
    async (client, trustedActorId) => {
      // 1. Lock the project row first (FOR UPDATE)
      const projectRes = await client.query(
        `SELECT p.project_id, p.project_status, p.current_stage_id, ps.stage_order
           FROM public.projects p
           LEFT JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
          WHERE p.project_id = $1
          FOR UPDATE OF p`,
        [clean.projectId]
      );

      const project = projectRes.rows[0];
      if (!project) {
        throw new FinanceError('Project not found.', { statusCode: 404 });
      }

      // 2. Check idempotency before rejecting non-ACTIVE project or allocating a payment number
      const existingPayment = await findExistingIdempotentPayment(
        client,
        clean.projectId,
        clean.idempotencyKey
      );
      if (existingPayment) {
        if (isSamePaymentPayload(existingPayment, clean)) {
          return mapPaymentRow(existingPayment, { idempotentReplay: true });
        }
        throw new FinanceError('Idempotency key has already been used for a different payment payload.', {
          statusCode: 409,
          code: 'IDEMPOTENCY_CONFLICT',
        });
      }

      if (project.project_status !== 'ACTIVE') {
        throw new FinanceError(`Cannot record payments for a ${project.project_status} project.`, {
          statusCode: 409,
        });
      }

      // 3. Resolve ACCEPTED quotation, then existing invoice (consistent lock order: project -> quotation -> invoice)
      const quotationRes = await client.query(
        `SELECT quotation_id, project_id, total_amount, currency_code
           FROM public.quotations
          WHERE project_id = $1
            AND quotation_status = 'ACCEPTED'
          FOR UPDATE`,
        [clean.projectId]
      );
      if (quotationRes.rows.length > 1) {
        throw new FinanceError('Cannot record payment: multiple ACCEPTED quotations found for this project.', {
          statusCode: 409,
        });
      }
      const acceptedQuotation = quotationRes.rows[0] || null;

      const invoiceRes = await client.query(
        `SELECT invoice_id, project_id, quotation_id, total_amount, currency_code
           FROM public.invoices
          WHERE project_id = $1
          FOR UPDATE`,
        [clean.projectId]
      );
      const invoice = invoiceRes.rows[0] || null;

      if (!acceptedQuotation) {
        throw new FinanceError('Cannot record payment: project has no ACCEPTED quotation.', {
          statusCode: 409,
        });
      }

      const acceptedQuotationId = requireExactBigIntString(
        acceptedQuotation.quotation_id,
        'acceptedQuotation.quotation_id'
      );

      if (invoice) {
        if (invoice.quotation_id === null || invoice.quotation_id === undefined) {
          throw new FinanceError('Cannot record payment: project invoice is missing its quotation association.', {
            statusCode: 409,
          });
        }
        const invoiceQuotationId = requireExactBigIntString(invoice.quotation_id, 'invoice.quotation_id');
        if (invoiceQuotationId !== acceptedQuotationId) {
          throw new FinanceError(
            'Cannot record payment: project invoice is not associated with the active accepted quotation.',
            { statusCode: 409 }
          );
        }
      }

      if (!invoice && clean.paymentType === 'FINAL') {
        throw new FinanceError('Cannot record a FINAL payment before an invoice has been issued for this project.', {
          statusCode: 409,
        });
      }

      const invoiceId = invoice ? requireExactBigIntString(invoice.invoice_id, 'invoice.invoice_id') : null;
      const limitTotalRaw = invoice ? invoice.total_amount : acceptedQuotation.total_amount;

      const rawCurrency = invoice
        ? invoice.currency_code
        : acceptedQuotation.currency_code;

      if (typeof rawCurrency !== 'string' || !/^[A-Z]{3}$/.test(rawCurrency.trim().toUpperCase())) {
        throw new FinanceError(
          invoice
            ? 'Unable to resolve a valid currency for this payment from the project invoice.'
            : 'Unable to resolve a valid currency for this payment from the accepted quotation.',
          { statusCode: 409 }
        );
      }
      const currencyCode = rawCurrency.trim().toUpperCase();

      // 4. Respect approved reversals when checking remaining payable balance (fail-safe parsing)
      const limitTotalScaled = parseScaledDecimal(limitTotalRaw, {
        allowZero: true,
        maxScaled: MAX_TOTAL_SCALED,
      });
      if (limitTotalScaled === null) {
        throw new FinanceError(
          'Unable to verify payment limit: invoice or accepted quotation total is invalid.',
          { statusCode: 409 }
        );
      }

      const effectivePaidRes = await client.query(
        'SELECT public.get_project_effective_paid_total($1) AS effective_paid_total',
        [clean.projectId]
      );
      const effectivePaidRaw = effectivePaidRes.rows[0]?.effective_paid_total;
      const effectivePaidScaled = parseScaledDecimal(effectivePaidRaw, {
        allowZero: true,
        maxScaled: MAX_TOTAL_SCALED,
      });
      if (effectivePaidScaled === null) {
        throw new FinanceError(
          'Unable to verify payment limit: effective paid total is invalid or unavailable.',
          { statusCode: 409 }
        );
      }

      if (effectivePaidScaled + clean.amountScaled > limitTotalScaled) {
        throw new FinanceError(
          `Payment amount exceeds the allowed total (${formatScaledDecimal(limitTotalScaled)} ${currencyCode}).`,
          { statusCode: 400 }
        );
      }

      // 5. Allocate payment number only after validation, locking, and idempotency check
      const paymentNumber = await financeFoundationService.allocateDocumentNumber(
        client,
        'CUSTOMER_PAYMENT'
      );

      // 6. Insert payment (never include payment_id; received_by comes from trusted actor)
      let createdPayment = null;
      await client.query('SAVEPOINT sp_payment_insert');
      try {
        const insertRes = await client.query(
          `INSERT INTO public.payments (
             project_id,
             invoice_id,
             payment_number,
             payment_type,
             amount,
             payment_method,
             payment_date,
             reference_number,
             received_by,
             payment_notes,
             idempotency_key,
             currency_code
           ) VALUES (
             $1,
             $2,
             $3,
             $4,
             $5,
             $6,
             COALESCE($7::timestamptz, CURRENT_TIMESTAMP),
             $8,
             $9,
             $10,
             $11::uuid,
             $12
           )
           RETURNING payment_id,
                     project_id,
                     invoice_id,
                     payment_number,
                     payment_type,
                     amount,
                     payment_method,
                     payment_date,
                     reference_number,
                     received_by,
                     payment_notes,
                     idempotency_key,
                     currency_code,
                     created_at`,
          [
            clean.projectId,
            invoiceId,
            paymentNumber,
            clean.paymentType,
            clean.amount,
            clean.paymentMethod,
            clean.paymentDate,
            clean.referenceNumber,
            trustedActorId,
            clean.notes,
            clean.idempotencyKey,
            currencyCode,
          ]
        );
        createdPayment = insertRes.rows[0];
        await client.query('RELEASE SAVEPOINT sp_payment_insert');
      } catch (err) {
        if (err && err.code === '23505') {
          await client.query('ROLLBACK TO SAVEPOINT sp_payment_insert');
          const concurrentExisting = await findExistingIdempotentPayment(
            client,
            clean.projectId,
            clean.idempotencyKey
          );
          if (concurrentExisting) {
            if (isSamePaymentPayload(concurrentExisting, clean)) {
              return mapPaymentRow(concurrentExisting, { idempotentReplay: true });
            }
            throw new FinanceError('Idempotency key has already been used for a different payment payload.', {
              statusCode: 409,
              code: 'IDEMPOTENCY_CONFLICT',
            });
          }
        }
        throw err;
      }

      const mapped = mapPaymentRow(createdPayment, { idempotentReplay: false });

      // 7. Record finance audit in the same transaction
      await financeFoundationService.recordFinanceAudit(client, {
        entityType: 'PAYMENT',
        entityId: String(mapped.paymentId),
        actionType: 'CREATE',
        newValues: {
          paymentId: mapped.paymentId,
          projectId: mapped.projectId,
          invoiceId: mapped.invoiceId,
          paymentNumber: mapped.paymentNumber,
          paymentType: mapped.paymentType,
          amount: mapped.amount,
          paymentMethod: mapped.paymentMethod,
          paymentDate: mapped.paymentDate,
          referenceNumber: mapped.referenceNumber,
          currencyCode: mapped.currencyCode,
          receivedBy: mapped.receivedBy,
        },
      });

      // 8. Auto-advance Stage 5 (ADVANCE_PAYMENT) -> Stage 6 (PRODUCTION_AND_QUALITY)
      // when cumulative effective ADVANCE payments meet or exceed 30% of the accepted quotation total.
      if (Number(project.stage_order) === STAGE_ADVANCE_PAYMENT_ORDER && clean.paymentType === 'ADVANCE') {
        const acceptedQuotationTotalScaled = parseScaledDecimal(acceptedQuotation.total_amount, {
          allowZero: true,
          maxScaled: MAX_TOTAL_SCALED,
        });
        if (acceptedQuotationTotalScaled !== null) {
          const requiredAdvanceScaled = computeRequiredAdvanceScaled(acceptedQuotationTotalScaled);
          const effectiveAdvanceRes = await client.query(
            'SELECT public.get_project_effective_advance_total($1) AS effective_advance_total',
            [clean.projectId]
          );
          const effectiveAdvanceScaled = parseScaledDecimal(
            effectiveAdvanceRes.rows[0]?.effective_advance_total,
            { allowZero: true, maxScaled: MAX_TOTAL_SCALED }
          );

          if (effectiveAdvanceScaled !== null && effectiveAdvanceScaled >= requiredAdvanceScaled) {
            const stage6Res = await client.query(
              `SELECT stage_id
                 FROM public.project_stages
                WHERE stage_order = $1
                  AND is_active = TRUE
                LIMIT 1`,
              [STAGE_PRODUCTION_ORDER]
            );
            const stage6Id = stage6Res.rows[0]?.stage_id;
            if (stage6Id) {
              await client.query(
                'SELECT public.change_project_stage($1, $2, $3, $4, $5)',
                [
                  clean.projectId,
                  trustedActorId,
                  Number(stage6Id),
                  false,
                  `Advance payment threshold (30%) met with ${mapped.paymentNumber || 'payment'}.`,
                ]
              );
              mapped.stageAdvanced = true;
            }
          }
        }
      }

      // 9. Auto-complete the project when in Stage 8 (FINAL_PAYMENT_AND_COMPLETION)
      // and this payment brings effective paid total to match the invoice total,
      // with all non-cancelled installations completed and Owner-verified.
      if (
        invoice &&
        Number(project.stage_order) === STAGE_FINAL_PAYMENT_ORDER &&
        (effectivePaidScaled + clean.amountScaled) === limitTotalScaled
      ) {
        const instCheckRes = await client.query(
          `SELECT COUNT(*) FILTER (WHERE installation_status = 'COMPLETED') AS completed_count,
                  COUNT(*) FILTER (WHERE installation_status = 'INCOMPLETE') AS incomplete_count,
                  COUNT(*) FILTER (
                    WHERE installation_status = 'COMPLETED'
                      AND (verified_by IS NULL OR verified_at IS NULL)
                  ) AS unverified_count
             FROM public.installations
            WHERE project_id = $1`,
          [clean.projectId]
        );
        const inst = instCheckRes.rows[0];
        if (
          inst &&
          Number(inst.completed_count) > 0 &&
          Number(inst.incomplete_count) === 0 &&
          Number(inst.unverified_count) === 0
        ) {
          await client.query(
            'SELECT public.change_project_status($1, $2, $3, $4)',
            [
              clean.projectId,
              trustedActorId,
              'COMPLETED',
              `Final payment received in full (${mapped.paymentNumber || 'payment'}). Project completed.`,
            ]
          );
          mapped.projectCompleted = true;
        }
      }

      return mapped;
    },
    'Unable to record payment.'
  );
}

module.exports = {
  ALLOWED_PAYMENT_ROLES,
  FinanceError,
  createPayment,
  mapPaymentRow,
};
