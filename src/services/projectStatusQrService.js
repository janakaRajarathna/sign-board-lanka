'use strict';

const crypto = require('crypto');
const pool = require('../config/database');
const qrService = require('./qrService');

const TOKEN_PATTERN = /^([1-9]\d*)\.([0-9a-f]{64})$/;

function parsePositiveId(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? String(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    return trimmed;
  }
  return null;
}

function getSigningSecret() {
  const secret =
    (typeof process.env.PROJECT_STATUS_QR_SECRET === 'string' && process.env.PROJECT_STATUS_QR_SECRET.trim()) ||
    (typeof process.env.SESSION_SECRET === 'string' && process.env.SESSION_SECRET.trim()) ||
    '';

  if (!secret) {
    throw new Error('PROJECT_STATUS_QR_SECRET or SESSION_SECRET must be configured.');
  }
  return secret;
}

function computeTokenHmac(projectId, secret) {
  return crypto
    .createHmac('sha256', secret)
    .update(`sbl-project-status-v1:${projectId}`)
    .digest('hex');
}

function createProjectStatusToken(projectId) {
  const parsedId = parsePositiveId(projectId);
  if (!parsedId) {
    throw new Error('Valid positive projectId is required.');
  }
  const secret = getSigningSecret();
  const sig = computeTokenHmac(parsedId, secret);
  return `${parsedId}.${sig}`;
}

function verifyProjectStatusToken(token) {
  if (typeof token !== 'string') return null;
  const match = TOKEN_PATTERN.exec(token.trim());
  if (!match) return null;

  const projectId = match[1];
  const providedHex = match[2];

  let secret;
  try {
    secret = getSigningSecret();
  } catch (_err) {
    return null;
  }

  const expectedHex = computeTokenHmac(projectId, secret);
  const a = Buffer.from(providedHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  return projectId;
}

function normalizeBaseUrl(baseUrl) {
  const candidate = (typeof baseUrl === 'string' && baseUrl.trim()) || process.env.APP_BASE_URL || '';
  if (!candidate) {
    throw new Error('APP_BASE_URL is not configured.');
  }
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('APP_BASE_URL must use http or https.');
  }
  return parsed.origin;
}

async function buildProjectStatusQrAssets({ projectId, baseUrl, includePngBuffer = false } = {}) {
  const origin = normalizeBaseUrl(baseUrl);
  const token = createProjectStatusToken(projectId);
  const trackUrl = `${origin}/track/${token}`;
  const qrDataUrl = await qrService.generateQrDataUrl(trackUrl);
  const qrPngBuffer = includePngBuffer ? await qrService.generateQrPngBuffer(trackUrl) : null;
  return {
    token,
    trackUrl,
    qrDataUrl,
    qrPngBuffer,
  };
}

/**
 * Fetches strictly customer-safe project status and 8-stage progression for a verified QR token.
 * Never exposes budgets, costs, margins, internal reasons, or staff-only notes.
 */
async function getPublicProjectStatusByToken(token) {
  const projectId = verifyProjectStatusToken(token);
  if (!projectId) {
    return null;
  }

  const projectRes = await pool.query(
    `SELECT p.project_id, p.project_code, p.project_name, p.project_status,
            p.created_at, p.completed_at,
            c.full_name AS customer_name,
            ps.stage_order AS current_stage_order,
            ps.stage_name AS current_stage_name
       FROM public.projects p
       JOIN public.customers c ON c.customer_id = p.customer_id
       JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
      WHERE p.project_id = $1`,
    [projectId]
  );

  const row = projectRes.rows[0];
  if (!row) {
    return null;
  }

  const [stagesRes, historyRes] = await Promise.all([
    pool.query(
      `SELECT stage_order, stage_name
         FROM public.project_stages
        ORDER BY stage_order ASC`
    ),
    pool.query(
      `SELECT ps.stage_name AS new_stage_name,
              h.changed_at
         FROM public.project_status_history h
         JOIN public.project_stages ps ON ps.stage_id = h.new_stage_id
        WHERE h.project_id = $1
          AND h.new_stage_id IS NOT NULL
        ORDER BY h.changed_at DESC, h.history_id DESC
        LIMIT 8`,
      [projectId]
    ),
  ]);

  const currentOrder = Number(row.current_stage_order);
  const isCompleted = row.project_status === 'COMPLETED';

  const stages = (stagesRes.rows || []).map((st) => {
    const order = Number(st.stage_order);
    let state = 'upcoming';
    if (isCompleted || order < currentOrder) {
      state = 'completed';
    } else if (order === currentOrder) {
      state = 'current';
    }
    return {
      stageOrder: order,
      stageName: st.stage_name,
      state,
    };
  });

  return {
    projectCode: row.project_code,
    projectName: row.project_name,
    customerName: row.customer_name,
    projectStatus: row.project_status,
    createdAt: row.created_at,
    completedAt: row.completed_at || null,
    currentStage: {
      stageOrder: currentOrder,
      stageName: row.current_stage_name,
    },
    stages,
    recentUpdates: (historyRes.rows || []).map((h) => ({
      stageName: h.new_stage_name,
      changedAt: h.changed_at,
    })),
  };
}

module.exports = {
  createProjectStatusToken,
  verifyProjectStatusToken,
  buildProjectStatusQrAssets,
  getPublicProjectStatusByToken,
};
