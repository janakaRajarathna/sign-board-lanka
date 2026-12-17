'use strict';

const financeFoundationService = require('./financeFoundationService');
const {
  parsePositiveInteger,
  parsePositiveBigIntString,
  validateRequestReversalInput,
  validateReviewReversalInput,
} = require('../validators/paymentValidator');

const { FinanceError } = financeFoundationService;

const ALLOWED_REVERSAL_REQUEST_ROLES = Object.freeze(['OWNER', 'ACCOUNTS']);
const ALLOWED_REVERSAL_REVIEW_ROLES = Object.freeze(['OWNER']);
const VALID_REVIEW_DECISIONS = Object.freeze(['APPROVED', 'REJECTED']);

function isAuthorizedRequestRole(role) {
  return role === 'OWNER' || role === 'ACCOUNTS';
}

function isAuthorizedReviewRole(role) {
  return role === 'OWNER';
}

function assertAuthorizedReversalActor(userId, userRole, { reviewOnly = false } = {}) {
  const actorId = parsePositiveInteger(userId);
  if (!actorId) {
    throw new FinanceError('Unauthorized: valid authenticated user is required.', {
      statusCode: 401,
    });
  }

  if (reviewOnly) {
    if (!isAuthorizedReviewRole(userRole)) {
      throw new FinanceError('Forbidden: only OWNER may approve or reject payment reversals.', {
        statusCode: 403,
      });
    }
  } else if (!isAuthorizedRequestRole(userRole)) {
    throw new FinanceError('Forbidden: only OWNER or ACCOUNTS may request payment reversals.', {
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

function mapReversalRow(row) {
  return {
    reversalId: requireExactBigIntString(row.reversal_id, 'reversal_id'),
    paymentId: requireExactBigIntString(row.payment_id, 'payment_id'),
    projectId: requireExactBigIntString(row.project_id, 'project_id'),
    reversalStatus: row.reversal_status,
    reason: row.reason,
    requestedBy: requireExactBigIntString(row.requested_by, 'requested_by'),
    requestedAt: row.requested_at || null,
    reviewedBy: row.reviewed_by !== null && row.reviewed_by !== undefined
      ? requireExactBigIntString(row.reviewed_by, 'reviewed_by')
      : null,
    reviewedAt: row.reviewed_at || null,
    reviewNotes: row.review_notes || null,
    createdAt: row.created_at || null,
  };
}

/**
 * Requests a full payment reversal (PENDING) for an ACTIVE project.
 * Allowed for OWNER and ACCOUNTS.
 * Database triggers handle timestamping and finance audit recording.
 */
async function requestPaymentReversal({
  userId,
  userRole,
  projectId,
  paymentId,
  reason,
} = {}) {
  const actorId = assertAuthorizedReversalActor(userId, userRole, { reviewOnly: false });

  const validation = validateRequestReversalInput({
    projectId,
    paymentId,
    reason,
  });

  if (!validation.valid) {
    throw new FinanceError('Please fix the validation errors in the payment reversal request.', {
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
        `SELECT project_id, project_status
           FROM public.projects
          WHERE project_id = $1
          FOR UPDATE`,
        [clean.projectId]
      );

      const project = projectRes.rows[0];
      if (!project) {
        throw new FinanceError('Project not found.', { statusCode: 404 });
      }
      if (project.project_status !== 'ACTIVE') {
        throw new FinanceError(`Cannot request payment reversals for a ${project.project_status} project.`, {
          statusCode: 409,
        });
      }

      // 2. Lock and retrieve the payment
      const paymentRes = await client.query(
        `SELECT payment_id, project_id, payment_number, payment_type, amount, payment_method
           FROM public.payments
          WHERE payment_id = $1
          FOR UPDATE`,
        [clean.paymentId]
      );

      const payment = paymentRes.rows[0];
      if (!payment) {
        throw new FinanceError('Payment not found.', { statusCode: 404 });
      }
      if (requireExactBigIntString(payment.project_id, 'payment.project_id') !== clean.projectId) {
        throw new FinanceError('Payment does not belong to the specified project.', {
          statusCode: 409,
        });
      }

      // 3. Ensure no PENDING or APPROVED reversal already exists for this payment
      const existingRes = await client.query(
        `SELECT reversal_id, reversal_status
           FROM public.payment_reversals
          WHERE payment_id = $1
            AND reversal_status IN ('PENDING', 'APPROVED')`,
        [clean.paymentId]
      );
      const existingReversal = existingRes.rows[0];
      if (existingReversal) {
        throw new FinanceError(
          `A ${existingReversal.reversal_status} reversal already exists for this payment.`,
          { statusCode: 409 }
        );
      }

      // 4. Insert PENDING reversal; DB triggers handle audit & timestamps
      const insertRes = await client.query(
        `INSERT INTO public.payment_reversals (
           payment_id,
           project_id,
           reversal_status,
           reason,
           requested_by
         ) VALUES ($1, $2, 'PENDING', $3, $4)
         RETURNING reversal_id,
                   payment_id,
                   project_id,
                   reversal_status,
                   reason,
                   requested_by,
                   requested_at,
                   reviewed_by,
                   reviewed_at,
                   review_notes,
                   created_at`,
        [clean.paymentId, clean.projectId, clean.reason, trustedActorId]
      );

      return mapReversalRow(insertRes.rows[0]);
    },
    'Unable to request payment reversal.'
  );
}

/**
 * Approves or rejects a PENDING payment reversal.
 * Restricted to OWNER only.
 * Enforces project -> payment -> reversal locking and transactional association checks.
 * Database triggers handle reviewed_at, invoice total reconciliation, and finance audit.
 */
async function reviewPaymentReversal({
  userId,
  userRole,
  paymentId,
  reversalId,
  decision,
  reviewNotes,
} = {}) {
  const actorId = assertAuthorizedReversalActor(userId, userRole, { reviewOnly: true });

  const fieldErrors = {};
  const parsedPaymentId = parsePositiveBigIntString(paymentId);
  if (!parsedPaymentId) {
    fieldErrors.paymentId = 'Please select a valid payment.';
  }

  const parsedReversalId = parsePositiveBigIntString(reversalId);
  if (!parsedReversalId) {
    fieldErrors.reversalId = 'Please select a valid payment reversal.';
  }

  const cleanDecision = typeof decision === 'string' ? decision.trim().toUpperCase() : '';
  if (cleanDecision !== 'APPROVED' && cleanDecision !== 'REJECTED') {
    fieldErrors.decision = 'Review decision must be APPROVED or REJECTED.';
  }

  const notesValidation = validateReviewReversalInput({ reviewNotes });
  if (!notesValidation.valid) {
    Object.assign(fieldErrors, notesValidation.fieldErrors);
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new FinanceError('Please fix the validation errors in the reversal review.', {
      statusCode: 400,
      fieldErrors,
    });
  }

  const cleanReviewNotes = notesValidation.value.reviewNotes;

  return financeFoundationService.withFinanceActorTransaction(
    actorId,
    async (client, trustedActorId) => {
      // 1. Lookup reversal's project_id and payment_id so we can lock in project -> payment -> reversal order
      const lookupRes = await client.query(
        `SELECT reversal_id, project_id, payment_id
           FROM public.payment_reversals
          WHERE reversal_id = $1`,
        [parsedReversalId]
      );
      const lookup = lookupRes.rows[0];
      if (!lookup) {
        throw new FinanceError('Payment reversal not found.', { statusCode: 404 });
      }

      const lookupProjectId = requireExactBigIntString(lookup.project_id, 'reversal.project_id');
      const lookupPaymentId = requireExactBigIntString(lookup.payment_id, 'reversal.payment_id');

      // 2. Lock the project row first (FOR UPDATE)
      const projectRes = await client.query(
        `SELECT project_id, project_status
           FROM public.projects
          WHERE project_id = $1
          FOR UPDATE`,
        [lookupProjectId]
      );
      const project = projectRes.rows[0];
      if (!project) {
        throw new FinanceError('Project not found.', { statusCode: 404 });
      }
      if (project.project_status !== 'ACTIVE') {
        throw new FinanceError(`Cannot review payment reversals for a ${project.project_status} project.`, {
          statusCode: 409,
        });
      }

      // 3. Lock the payment row second (FOR UPDATE)
      const paymentRes = await client.query(
        `SELECT payment_id, project_id
           FROM public.payments
          WHERE payment_id = $1
          FOR UPDATE`,
        [lookupPaymentId]
      );
      const payment = paymentRes.rows[0];
      if (!payment) {
        throw new FinanceError('Payment not found.', { statusCode: 404 });
      }

      // 4. Lock the reversal row third (FOR UPDATE)
      const reversalRes = await client.query(
        `SELECT reversal_id,
                payment_id,
                project_id,
                reversal_status,
                reason,
                requested_by,
                requested_at,
                reviewed_by,
                reviewed_at,
                review_notes,
                created_at
           FROM public.payment_reversals
          WHERE reversal_id = $1
          FOR UPDATE`,
        [parsedReversalId]
      );
      const reversal = reversalRes.rows[0];
      if (!reversal) {
        throw new FinanceError('Payment reversal not found.', { statusCode: 404 });
      }

      // 5. Verify locked reversal's payment_id matches supplied paymentId
      const lockedReversalPaymentId = requireExactBigIntString(reversal.payment_id, 'reversal.payment_id');
      if (lockedReversalPaymentId !== parsedPaymentId) {
        throw new FinanceError('Payment reversal does not belong to the specified payment.', {
          statusCode: 409,
        });
      }

      // 6. Verify locked reversal's project_id matches locked payment's project_id
      const lockedReversalProjectId = requireExactBigIntString(reversal.project_id, 'reversal.project_id');
      const lockedPaymentProjectId = requireExactBigIntString(payment.project_id, 'payment.project_id');
      if (lockedReversalProjectId !== lockedPaymentProjectId) {
        throw new FinanceError('Payment reversal project does not match the payment project.', {
          statusCode: 409,
        });
      }

      // 7. Require PENDING status
      if (reversal.reversal_status !== 'PENDING') {
        throw new FinanceError(
          `Payment reversal is already ${reversal.reversal_status} and cannot be reviewed.`,
          { statusCode: 409 }
        );
      }

      // 8. Update only allowed review fields; DB triggers set reviewed_at, reconcile invoice, and audit
      const updateRes = await client.query(
        `UPDATE public.payment_reversals
            SET reversal_status = $1,
                reviewed_by = $2,
                review_notes = $3
          WHERE reversal_id = $4
         RETURNING reversal_id,
                   payment_id,
                   project_id,
                   reversal_status,
                   reason,
                   requested_by,
                   requested_at,
                   reviewed_by,
                   reviewed_at,
                   review_notes,
                   created_at`,
        [cleanDecision, trustedActorId, cleanReviewNotes, parsedReversalId]
      );

      return mapReversalRow(updateRes.rows[0]);
    },
    'Unable to review payment reversal.'
  );
}

module.exports = {
  ALLOWED_REVERSAL_REQUEST_ROLES,
  ALLOWED_REVERSAL_REVIEW_ROLES,
  VALID_REVIEW_DECISIONS,
  FinanceError,
  requestPaymentReversal,
  reviewPaymentReversal,
  mapReversalRow,
};
