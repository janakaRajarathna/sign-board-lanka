'use strict';

const financeFoundationService = require('./financeFoundationService');
const {
  MAX_REASON_LEN,
  parsePositiveInteger,
  parseScaledDecimal,
  formatScaledDecimal,
} = require('../validators/paymentValidator');

const { FinanceError } = financeFoundationService;

const ALLOWED_PRODUCTION_APPROVAL_ROLES = Object.freeze(['OWNER']);
const MAX_TOTAL_SCALED = 99999999999999n; // NUMERIC(14,2)

function isAuthorizedProductionApprovalRole(role) {
  return role === 'OWNER';
}

function assertAuthorizedOwnerActor(userId, userRole) {
  const actorId = parsePositiveInteger(userId);
  if (!actorId) {
    throw new FinanceError('Unauthorized: valid authenticated user is required.', {
      statusCode: 401,
    });
  }
  if (!isAuthorizedProductionApprovalRole(userRole)) {
    throw new FinanceError('Forbidden: only OWNER may grant a special production approval.', {
      statusCode: 403,
    });
  }
  return actorId;
}

/**
 * Computes 30% of the accepted quotation's tax-inclusive total_amount,
 * rounded half-up to 2 decimal places matching PostgreSQL ROUND(total * 0.30, 2).
 */
function computeRequiredAdvanceScaled(quotationTotalScaled) {
  return (quotationTotalScaled * 30n + 50n) / 100n;
}

function normalizeBigIntId(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value <= 0 || !Number.isSafeInteger(value)) {
      throw new FinanceError('Invalid BIGINT identifier: number must be a positive safe integer.', {
        statusCode: 400,
      });
    }
    return value;
  }
  if (typeof value === 'bigint') {
    if (value <= 0n) {
      throw new FinanceError('Invalid BIGINT identifier: value must be positive.', {
        statusCode: 400,
      });
    }
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw new FinanceError('Invalid BIGINT identifier: string must be a positive integer.', {
        statusCode: 400,
      });
    }
    return BigInt(trimmed) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(trimmed) : trimmed;
  }
  throw new FinanceError('Invalid BIGINT identifier.', {
    statusCode: 400,
  });
}

function parsePositiveBigIntParam(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    return value > 0n ? value.toString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      return null;
    }
    return trimmed;
  }
  return null;
}

function mapProductionApprovalRow(row) {
  const requiredScaled = parseScaledDecimal(row.required_advance_amount, {
    allowZero: true,
    maxScaled: MAX_TOTAL_SCALED,
  });
  const effectiveScaled = parseScaledDecimal(row.effective_advance_at_approval, {
    allowZero: true,
    maxScaled: MAX_TOTAL_SCALED,
  });

  return {
    approvalId: normalizeBigIntId(row.approval_id),
    projectId: normalizeBigIntId(row.project_id),
    quotationId: normalizeBigIntId(row.quotation_id),
    requiredAdvanceAmount: requiredScaled !== null
      ? formatScaledDecimal(requiredScaled)
      : String(row.required_advance_amount),
    effectiveAdvanceAtApproval: effectiveScaled !== null
      ? formatScaledDecimal(effectiveScaled)
      : String(row.effective_advance_at_approval),
    reason: row.reason,
    approvedBy: normalizeBigIntId(row.approved_by),
    approvedAt: row.approved_at || null,
    createdAt: row.created_at || null,
  };
}

/**
 * Grants an OWNER-only special production approval when effective advance payments
 * are below 30% of the ACCEPTED quotation's tax-inclusive total_amount.
 * Database triggers handle timestamping and finance_audit_history recording.
 */
async function createProductionApproval({ userId, userRole, projectId, reason } = {}) {
  const actorId = assertAuthorizedOwnerActor(userId, userRole);

  const fieldErrors = {};
  const parsedProjectId = parsePositiveInteger(projectId);
  if (!parsedProjectId) {
    fieldErrors.projectId = 'Please select a valid project.';
  }

  let cleanReason = null;
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    fieldErrors.reason = 'A reason is required for special production approval.';
  } else {
    const trimmed = reason.trim();
    if (trimmed.length > MAX_REASON_LEN) {
      fieldErrors.reason = `Reason cannot exceed ${MAX_REASON_LEN} characters.`;
    } else {
      cleanReason = trimmed;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new FinanceError('Please fix the validation errors in the special production approval request.', {
      statusCode: 400,
      fieldErrors,
    });
  }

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
        [parsedProjectId]
      );
      const project = projectRes.rows[0];
      if (!project) {
        throw new FinanceError('Project not found.', { statusCode: 404 });
      }
      if (project.project_status !== 'ACTIVE') {
        throw new FinanceError(`Cannot grant special production approval for a ${project.project_status} project.`, {
          statusCode: 409,
        });
      }

      // 2. Lock and retrieve the ACCEPTED quotation
      const quotationRes = await client.query(
        `SELECT quotation_id, project_id, quotation_status, total_amount
           FROM public.quotations
          WHERE project_id = $1
            AND quotation_status = 'ACCEPTED'
          FOR UPDATE`,
        [parsedProjectId]
      );
      const acceptedQuotation = quotationRes.rows[0];
      if (!acceptedQuotation) {
        throw new FinanceError('Special production approval requires an ACCEPTED quotation.', {
          statusCode: 409,
        });
      }

      // 3. Validate quotation ID and tax-inclusive quotation total; calculate 30% required advance using BigInt
      const quotationIdParam = parsePositiveBigIntParam(acceptedQuotation.quotation_id);
      if (quotationIdParam === null) {
        throw new FinanceError('Accepted quotation quotation_id is invalid.', {
          statusCode: 409,
        });
      }

      const quotationTotalScaled = parseScaledDecimal(acceptedQuotation.total_amount, {
        allowZero: true,
        maxScaled: MAX_TOTAL_SCALED,
      });
      if (quotationTotalScaled === null) {
        throw new FinanceError('Accepted quotation total_amount is invalid.', {
          statusCode: 409,
        });
      }

      const requiredAdvanceScaled = computeRequiredAdvanceScaled(quotationTotalScaled);

      // 4. Retrieve effective advance total (approved reversals already excluded by DB function)
      const effectiveRes = await client.query(
        'SELECT public.get_project_effective_advance_total($1) AS effective_advance_total',
        [parsedProjectId]
      );
      const effectiveRaw = effectiveRes.rows[0]?.effective_advance_total;
      const effectiveAdvanceScaled = parseScaledDecimal(effectiveRaw, {
        allowZero: true,
        maxScaled: MAX_TOTAL_SCALED,
      });
      if (effectiveAdvanceScaled === null) {
        throw new FinanceError('Unable to verify effective advance total for this project.', {
          statusCode: 409,
        });
      }

      if (effectiveAdvanceScaled >= requiredAdvanceScaled) {
        throw new FinanceError(
          'Special production approval is not required when effective advance meets or exceeds 30% of the accepted quotation total.',
          { statusCode: 409 }
        );
      }

      // 5. Prevent duplicate approval for the same project and accepted quotation
      const existingRes = await client.query(
        `SELECT approval_id
           FROM public.project_production_approvals
          WHERE project_id = $1
            AND quotation_id = $2`,
        [parsedProjectId, quotationIdParam]
      );
      if (existingRes.rows.length > 0) {
        throw new FinanceError('A special production approval already exists for this project and accepted quotation.', {
          statusCode: 409,
        });
      }

      // 6. Insert approval; DB triggers enforce rules, set timestamps, and write finance_audit_history
      const insertRes = await client.query(
        `INSERT INTO public.project_production_approvals (
           project_id,
           quotation_id,
           required_advance_amount,
           effective_advance_at_approval,
           reason,
           approved_by
         ) VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING approval_id,
                   project_id,
                   quotation_id,
                   required_advance_amount,
                   effective_advance_at_approval,
                   reason,
                   approved_by,
                   approved_at,
                   created_at`,
        [
          parsedProjectId,
          quotationIdParam,
          formatScaledDecimal(requiredAdvanceScaled),
          formatScaledDecimal(effectiveAdvanceScaled),
          cleanReason,
          trustedActorId,
        ]
      );

      const mapped = mapProductionApprovalRow(insertRes.rows[0]);

      // 7. Auto-advance Stage 5 (ADVANCE_PAYMENT) -> Stage 6 (PRODUCTION_AND_QUALITY)
      if (Number(project.stage_order) === 5) {
        const stage6Res = await client.query(
          `SELECT stage_id
             FROM public.project_stages
            WHERE stage_order = 6
              AND is_active = TRUE
            LIMIT 1`
        );
        const stage6Id = stage6Res.rows[0]?.stage_id;
        if (stage6Id) {
          await client.query(
            'SELECT public.change_project_stage($1, $2, $3, $4, $5)',
            [
              parsedProjectId,
              trustedActorId,
              Number(stage6Id),
              false,
              `Special production approval granted by Owner: ${cleanReason}`,
            ]
          );
          mapped.stageAdvanced = true;
        }
      }

      return mapped;
    },
    'Unable to create special production approval.'
  );
}

module.exports = {
  ALLOWED_PRODUCTION_APPROVAL_ROLES,
  FinanceError,
  normalizeBigIntId,
  computeRequiredAdvanceScaled,
  createProductionApproval,
  mapProductionApprovalRow,
};
