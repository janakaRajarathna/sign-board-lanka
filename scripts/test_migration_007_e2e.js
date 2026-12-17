'use strict';

/**
 * Migration 007 – Disposable Database End-to-End Integration Test Suite
 *
 * Covers all 22 required PostgreSQL behaviors in Batch 7:
 *  1. Payment recording (multiple ADVANCE/FINAL, SBL-PAY- numbering, methods)
 *  2. Duplicate idempotency rejection (23505 on (project_id, idempotency_key))
 *  3. Payment amount limits (pre-invoice quotation cap & post-invoice balance cap)
 *  4. Currency validation (exact SQLSTATE P0001 on mismatch)
 *  5. Pre-invoice payments (invoice_id IS NULL)
 *  6. Invoice creation and pre-invoice payment reconciliation (advance_paid & balance_amount)
 *  7. Payment reversal request (PENDING, DB-set requested_at, REVERSAL_REQUESTED audit)
 *  8. ACCOUNTS reversal approval denial (42501)
 *  9. OWNER reversal approval & rejection (REVERSAL_REJECTED / REVERSAL_APPROVED)
 * 10. Effective payment totals (get_project_effective_advance_total / paid_total)
 * 11. 30% advance gate (normal transition & manual override both blocked below 30%)
 * 12. OWNER special production approval (allowed < 30%, blocked for non-OWNER & >= 30%)
 * 13. Special approval audit event (SPECIAL_PRODUCTION_APPROVED in finance_audit_history)
 * 14. Stage 5 -> 6 transition (succeeds after special approval or >= 30% advance)
 * 15. PM installation verification denial (42501)
 * 16. OWNER installation verification (sets verified_at; verified row immutable 42501)
 * 17. Installation cancellation and validation (reason required, immutable, ignored by gates)
 * 18. Invoice creation after installation verification (blocked if unverified/incomplete)
 * 19. Final payment and invoice balance (post-invoice FINAL payment reconciles to 0.00)
 * 20. Project completion guard (blocked until invoice + verified installations + full effective paid)
 * 21. Actual two-client concurrency and transaction safety (two pg clients racing on Project 11)
 * 22. Role/permission restrictions (PM/ACCOUNTS/OWNER boundaries & signboard_app ACLs)
 *
 * SEQUENCE GAP NOTE:
 * PostgreSQL IDENTITY/SERIAL sequences (payments_payment_id_seq, invoices_invoice_id_seq,
 * payment_reversals_reversal_id_seq, installations_installation_id_seq,
 * project_production_approvals_approval_id_seq, finance_audit_history_audit_id_seq,
 * project_status_history_history_id_seq) are non-transactional and do not roll back
 * when a transaction rolls back. Rolled-back E2E tests therefore advance sequence values
 * without leaving any committed rows or modifying Projects 8, 10, or 11.
 *
 * SAFETY:
 * - Requires explicit disposable DB approval (ALLOW_DISPOSABLE_DB_E2E=1).
 * - Never connects to the live database.
 * - Uses signboard_app role only.
 */

require('dotenv').config();

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const REQUIRED_DB = 'sign_board_lanka_erp_test_007';
const REQUIRED_USER = 'signboard_app';

if (
  process.env.ALLOW_DISPOSABLE_DB_E2E !== '1' ||
  process.env.PGDATABASE !== REQUIRED_DB ||
  process.env.PGUSER !== REQUIRED_USER ||
  !process.env.PGHOST ||
  !process.env.PGPORT
) {
  throw new Error(
    'SAFETY ABORT: E2E requires explicit approval, disposable database, signboard_app user, PGHOST and PGPORT.'
  );
}

const db = require('../src/config/database');

async function assertDisposableDb(client) {
  const { rows } = await client.query(`
    SELECT
      current_database() AS db_name,
      current_user AS db_user,
      session_user AS session_user
  `);

  assert.strictEqual(rows[0]?.db_name, REQUIRED_DB, 'Unexpected database');
  assert.strictEqual(rows[0]?.db_user, REQUIRED_USER, 'Unexpected database role');
  assert.strictEqual(rows[0]?.session_user, REQUIRED_USER, 'Unexpected session role');
}

async function setActor(client, userId) {
  await client.query("SELECT set_config('app.current_user_id', $1, true)", [String(userId)]);
}

async function insertQualityCheckPass(client, projectId, actorId) {
  await setActor(client, actorId);
  const res = await client.query(
    `INSERT INTO public.quality_checks (
       project_id, checked_by, result, remarks
     ) VALUES ($1, $2, 'PASS', 'E2E Quality Check PASS fixture')
     RETURNING quality_check_id::text`,
    [projectId, actorId]
  );
  return res.rows[0].quality_check_id;
}

async function expectPgError(client, query, values, expectedCode, expectedMessagePattern = null) {
  await client.query('SAVEPOINT expected_error');
  let actualError = null;
  try {
    await client.query(query, values);
  } catch (error) {
    actualError = error;
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT expected_error');
    await client.query('RELEASE SAVEPOINT expected_error');
  }

  assert.ok(actualError, `Expected PostgreSQL error ${expectedCode} for query: ${query}`);
  assert.strictEqual(
    actualError.code,
    expectedCode,
    `Expected SQLSTATE ${expectedCode}, got ${actualError.code}: ${actualError.message}`
  );
  if (expectedMessagePattern) {
    assert.match(actualError.message, expectedMessagePattern);
  }
  return actualError;
}

async function withRolledBackTx(fn) {
  const client = await db.connect();
  let transactionStarted = false;
  try {
    await assertDisposableDb(client);
    await client.query('BEGIN');
    transactionStarted = true;
    return await fn(client);
  } finally {
    let releaseError;
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (error) {
        releaseError = error;
      }
    }
    client.release(releaseError);
  }
}

describe('Migration 007 – Disposable DB E2E Integration Suite', () => {
  let ownerId;
  let accountsId;
  let pmId;
  let project11Quotation;

  before(async () => {
    const client = await db.connect();
    try {
      await assertDisposableDb(client);

      const { rows: userRows } = await client.query(
        `SELECT u.user_id::text AS user_id, r.role_name
           FROM public.users u
           JOIN public.roles r ON r.role_id = u.role_id
          WHERE u.is_active = TRUE
            AND r.role_name IN ('OWNER', 'ACCOUNTS', 'PROJECT_MANAGER')
          ORDER BY u.user_id ASC`
      );
      ownerId = userRows.find((r) => r.role_name === 'OWNER')?.user_id;
      accountsId = userRows.find((r) => r.role_name === 'ACCOUNTS')?.user_id;
      pmId = userRows.find((r) => r.role_name === 'PROJECT_MANAGER')?.user_id;
      assert.ok(ownerId && accountsId && pmId, 'Active OWNER, ACCOUNTS, and PROJECT_MANAGER users must exist');

      // Verify Project 11 baseline fixture exists and is untouched
      const { rows: qRows } = await client.query(
        `SELECT p.project_id::text,
                p.project_code,
                p.project_status,
                p.current_stage_id::text,
                q.quotation_id::text,
                q.quotation_number,
                q.currency_code,
                q.tax_enabled,
                q.tax_name,
                COALESCE(q.tax_rate, 0) AS tax_rate,
                q.subtotal,
                q.tax_amount,
                q.total_amount
           FROM public.projects p
           JOIN public.quotations q ON q.project_id = p.project_id AND q.quotation_status = 'ACCEPTED'
          WHERE p.project_id = 11`
      );
      assert.strictEqual(qRows.length, 1, 'Project 11 must have an ACCEPTED quotation');
      assert.strictEqual(qRows[0].project_code, 'SBL-2026-0009');
      assert.strictEqual(qRows[0].project_status, 'ACTIVE');
      assert.strictEqual(qRows[0].total_amount, '18000.00');
      project11Quotation = qRows[0];
    } finally {
      client.release();
    }
  });

  after(async () => {
    await db.end();
  });

  it('Tests 1-6: Payment recording, idempotency, limits, exact currency SQLSTATE, pre-invoice payments, and invoice reconciliation', async () => {
    await withRolledBackTx(async (client) => {
      await setActor(client, accountsId);

      // 1 & 5: Pre-invoice ADVANCE payments with multiple allowed methods (invoice_id IS NULL)
      const idempKey1 = crypto.randomUUID();
      const pay1 = await client.query(
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, reference_number, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900001', 'ADVANCE', 3000.00, 'BANK_TRANSFER', 'E2E-ADV-1', $1, $2::uuid, 'LKR')
         RETURNING payment_id::text, invoice_id`,
        [accountsId, idempKey1]
      );
      assert.ok(pay1.rows[0].payment_id);
      assert.strictEqual(pay1.rows[0].invoice_id, null);

      const pay2 = await client.query(
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, reference_number, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900002', 'ADVANCE', 2400.00, 'CASH', 'E2E-ADV-2', $1, $2::uuid, 'LKR')
         RETURNING payment_id::text`,
        [accountsId, crypto.randomUUID()]
      );
      assert.ok(pay2.rows[0].payment_id);

      // Verify CHEQUE and OTHER methods are accepted
      const pay3 = await client.query(
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, reference_number, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900003', 'ADVANCE', 500.00, 'CHEQUE', 'CHQ-1', $1, $2::uuid, 'LKR')
         RETURNING payment_id::text`,
        [accountsId, crypto.randomUUID()]
      );
      assert.ok(pay3.rows[0].payment_id);

      const pay4 = await client.query(
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, reference_number, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900004', 'ADVANCE', 500.00, 'OTHER', 'OTH-1', $1, $2::uuid, 'LKR')
         RETURNING payment_id::text`,
        [accountsId, crypto.randomUUID()]
      );
      assert.ok(pay4.rows[0].payment_id);

      // 2: Duplicate (project_id, idempotency_key) must fail with 23505
      await expectPgError(
        client,
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900005', 'ADVANCE', 100.00, 'CASH', $1, $2::uuid, 'LKR')`,
        [accountsId, idempKey1],
        '23505'
      );

      // 3: Pre-invoice payment exceeding accepted quotation total (18000 - 6400 = 11600 remaining) -> P0001
      await expectPgError(
        client,
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900006', 'ADVANCE', 11600.01, 'CASH', $1, $2::uuid, 'LKR')`,
        [accountsId, crypto.randomUUID()],
        'P0001',
        /exceeds the allowed total amount/i
      );

      // 4: Currency mismatch must fail with exact SQLSTATE P0001
      await expectPgError(
        client,
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900007', 'ADVANCE', 100.00, 'CASH', $1, $2::uuid, 'USD')`,
        [accountsId, crypto.randomUUID()],
        'P0001',
        /currency_code/i
      );

      // 6: Record Quality Check PASS, create and OWNER-verify an installation, then issue final invoice and verify pre-invoice reconciliation
      await insertQualityCheckPass(client, 11, pmId);
      const instRes = await client.query(
        `INSERT INTO public.installations (
           project_id, installation_date, team_details, installation_status, recorded_by
         ) VALUES (11, '2026-12-18', 'Team Alpha', 'INCOMPLETE', $1)
         RETURNING installation_id::text`,
        [pmId]
      );
      const instId = instRes.rows[0].installation_id;

      await client.query(
        `UPDATE public.installations SET installation_status = 'COMPLETED' WHERE installation_id = $1`,
        [instId]
      );

      await setActor(client, ownerId);
      await client.query(
        `UPDATE public.installations SET verified_by = $1 WHERE installation_id = $2`,
        [ownerId, instId]
      );

      await setActor(client, accountsId);
      const invRes = await client.query(
        `INSERT INTO public.invoices (
           project_id, quotation_id, invoice_number, invoice_date,
           subtotal, tax_rate, tax_amount, total_amount, issued_by,
           currency_code, tax_enabled, tax_name
         ) VALUES (
           11, $1, 'SBL-INV-900001', '2026-12-18',
           $2, $3, $4, $5, $6,
           $7, $8, $9
         )
         RETURNING invoice_id::text, advance_paid, balance_amount, invoice_status, issued_at`,
        [
          project11Quotation.quotation_id,
          project11Quotation.subtotal,
          project11Quotation.tax_rate,
          project11Quotation.tax_amount,
          project11Quotation.total_amount,
          accountsId,
          project11Quotation.currency_code,
          project11Quotation.tax_enabled,
          project11Quotation.tax_name,
        ]
      );
      const invoice = invRes.rows[0];
      assert.strictEqual(invoice.invoice_status, 'ISSUED');
      assert.ok(invoice.issued_at);
      assert.strictEqual(invoice.advance_paid, '6400.00');
      assert.strictEqual(invoice.balance_amount, '11600.00');

      // Pre-invoice payments retain invoice_id IS NULL
      const preInvCheck = await client.query(
        `SELECT invoice_id FROM public.payments WHERE payment_id = $1`,
        [pay1.rows[0].payment_id]
      );
      assert.strictEqual(preInvCheck.rows[0].invoice_id, null);
    });
  });

  it('Tests 7-10: Payment reversal request, ACCOUNTS denial, OWNER reject & approve, effective totals, and audit trail', async () => {
    await withRolledBackTx(async (client) => {
      await setActor(client, accountsId);
      const p1 = await client.query(
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900010', 'ADVANCE', 5400.00, 'BANK_TRANSFER', $1, $2::uuid, 'LKR')
         RETURNING payment_id::text`,
        [accountsId, crypto.randomUUID()]
      );
      const paymentId = p1.rows[0].payment_id;

      // 7: Request reversal as ACCOUNTS
      const rev1 = await client.query(
        `INSERT INTO public.payment_reversals (
           payment_id, project_id, reversal_status, reason, requested_by
         ) VALUES ($1, 11, 'PENDING', 'Wrong reference entered', $2)
         RETURNING reversal_id::text, requested_at`,
        [paymentId, accountsId]
      );
      const rev1Id = rev1.rows[0].reversal_id;
      assert.ok(rev1.rows[0].requested_at);

      // Pending reversal does NOT reduce effective totals
      let eff = await client.query(
        `SELECT public.get_project_effective_advance_total(11) AS adv,
                public.get_project_effective_paid_total(11) AS paid`
      );
      assert.strictEqual(eff.rows[0].adv, '5400.00');
      assert.strictEqual(eff.rows[0].paid, '5400.00');

      // 8: ACCOUNTS cannot approve or reject a reversal (42501)
      await expectPgError(
        client,
        `UPDATE public.payment_reversals
            SET reversal_status = 'APPROVED', reviewed_by = $1
          WHERE reversal_id = $2`,
        [accountsId, rev1Id],
        '42501'
      );

      // 9a: OWNER rejects the reversal -> effective totals remain 5400.00
      await setActor(client, ownerId);
      await client.query(
        `UPDATE public.payment_reversals
            SET reversal_status = 'REJECTED', reviewed_by = $1, review_notes = 'Receipt verified valid'
          WHERE reversal_id = $2`,
        [ownerId, rev1Id]
      );

      eff = await client.query(
        `SELECT public.get_project_effective_advance_total(11) AS adv,
                public.get_project_effective_paid_total(11) AS paid`
      );
      assert.strictEqual(eff.rows[0].adv, '5400.00');
      assert.strictEqual(eff.rows[0].paid, '5400.00');

      // 9b: ACCOUNTS requests a new reversal after rejection, OWNER approves -> effective totals become 0.00
      await setActor(client, accountsId);
      const rev2 = await client.query(
        `INSERT INTO public.payment_reversals (
           payment_id, project_id, reversal_status, reason, requested_by
         ) VALUES ($1, 11, 'PENDING', 'Bank bounced', $2)
         RETURNING reversal_id::text`,
        [paymentId, accountsId]
      );
      const rev2Id = rev2.rows[0].reversal_id;

      await setActor(client, ownerId);
      await client.query(
        `UPDATE public.payment_reversals
            SET reversal_status = 'APPROVED', reviewed_by = $1, review_notes = 'Confirmed bounced'
          WHERE reversal_id = $2`,
        [ownerId, rev2Id]
      );

      // 10: Effective totals exclude APPROVED reversal
      eff = await client.query(
        `SELECT public.get_project_effective_advance_total(11) AS adv,
                public.get_project_effective_paid_total(11) AS paid`
      );
      assert.strictEqual(eff.rows[0].adv, '0.00');
      assert.strictEqual(eff.rows[0].paid, '0.00');

      // Audit history captured both lifecycles
      const audit1 = await client.query(
        `SELECT action_type FROM public.finance_audit_history
          WHERE entity_type = 'PAYMENT_REVERSAL' AND entity_id = $1
          ORDER BY audit_id ASC`,
        [rev1Id]
      );
      assert.deepStrictEqual(
        audit1.rows.map((r) => r.action_type),
        ['REVERSAL_REQUESTED', 'REVERSAL_REJECTED']
      );

      const audit2 = await client.query(
        `SELECT action_type FROM public.finance_audit_history
          WHERE entity_type = 'PAYMENT_REVERSAL' AND entity_id = $1
          ORDER BY audit_id ASC`,
        [rev2Id]
      );
      assert.deepStrictEqual(
        audit2.rows.map((r) => r.action_type),
        ['REVERSAL_REQUESTED', 'REVERSAL_APPROVED']
      );
    });
  });

  it('Tests 11-14: 30% advance gate, manual override block, OWNER special production approval, audit event, and Stage 5 -> 6 transition', async () => {
    await withRolledBackTx(async (client) => {
      // Record 5399.99 (1 cent below 30% threshold of 5400.00)
      await setActor(client, accountsId);
      await client.query(
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900020', 'ADVANCE', 5399.99, 'CASH', $1, $2::uuid, 'LKR')`,
        [accountsId, crypto.randomUUID()]
      );

      // 11a: Normal Stage 5 -> 6 transition by PM blocked (P0001)
      await setActor(client, pmId);
      await expectPgError(
        client,
        `SELECT public.change_project_stage(11, $1, 6, false, 'Start production')`,
        [pmId],
        'P0001',
        /below 30%/i
      );

      // 11b: Manual override by OWNER ALSO blocked without special production approval (P0001)
      await setActor(client, ownerId);
      await expectPgError(
        client,
        `SELECT public.change_project_stage(11, $1, 6, true, 'Manual override attempt')`,
        [ownerId],
        'P0001',
        /below 30%/i
      );

      // 12a: Non-OWNER (ACCOUNTS) cannot grant special production approval (42501)
      await setActor(client, accountsId);
      await expectPgError(
        client,
        `INSERT INTO public.project_production_approvals (
           project_id, quotation_id, required_advance_amount, effective_advance_at_approval, reason, approved_by
         ) VALUES (11, $1, 5400.00, 5399.99, 'Unauthorized attempt', $2)`,
        [project11Quotation.quotation_id, accountsId],
        '42501'
      );

      // 12b: OWNER grants special production approval
      await setActor(client, ownerId);
      const appRes = await client.query(
        `INSERT INTO public.project_production_approvals (
           project_id, quotation_id, required_advance_amount, effective_advance_at_approval, reason, approved_by
         ) VALUES (11, $1, 5400.00, 5399.99, 'Trusted repeat client', $2)
         RETURNING approval_id::text, approved_at`,
        [project11Quotation.quotation_id, ownerId]
      );
      const approvalId = appRes.rows[0].approval_id;
      assert.ok(appRes.rows[0].approved_at);

      // 13: Special approval audit event logged
      const auditRes = await client.query(
        `SELECT action_type, reason
           FROM public.finance_audit_history
          WHERE entity_type = 'PRODUCTION_APPROVAL' AND entity_id = $1`,
        [approvalId]
      );
      assert.strictEqual(auditRes.rows.length, 1);
      assert.strictEqual(auditRes.rows[0].action_type, 'SPECIAL_PRODUCTION_APPROVED');
      assert.strictEqual(auditRes.rows[0].reason, 'Trusted repeat client');

      // 14: Stage 5 -> 6 transition by PM now succeeds
      await setActor(client, pmId);
      await client.query(
        `SELECT public.change_project_stage(11, $1, 6, false, 'Proceeding with OWNER special approval')`,
        [pmId]
      );
      const stageCheck = await client.query(
        `SELECT current_stage_id::text FROM public.projects WHERE project_id = 11`
      );
      assert.strictEqual(stageCheck.rows[0].current_stage_id, '6');
    });
  });

  it('Tests 15-20: Installation verification/cancellation, invoice gating, final payment, and project completion guard', async () => {
    await withRolledBackTx(async (client) => {
      // Pay 30% advance (5400.00) and move Stage 5 -> 6 -> 7
      await setActor(client, accountsId);
      await client.query(
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900030', 'ADVANCE', 5400.00, 'BANK_TRANSFER', $1, $2::uuid, 'LKR')`,
        [accountsId, crypto.randomUUID()]
      );

      await setActor(client, pmId);
      await client.query(`SELECT public.change_project_stage(11, $1, 6, false, '30% advance paid')`, [pmId]);
      await insertQualityCheckPass(client, 11, pmId);
      await client.query(`SELECT public.change_project_stage(11, $1, 7, false, 'Ready for installation')`, [pmId]);

      // Create two installations: instA (will be completed & verified) and instB (will be cancelled)
      const instA = (
        await client.query(
          `INSERT INTO public.installations (
             project_id, installation_date, team_details, installation_status, recorded_by
           ) VALUES (11, '2026-12-18', 'Team A', 'INCOMPLETE', $1)
           RETURNING installation_id::text`,
          [pmId]
        )
      ).rows[0].installation_id;

      const instB = (
        await client.query(
          `INSERT INTO public.installations (
             project_id, installation_date, team_details, installation_status, recorded_by
           ) VALUES (11, '2026-12-19', 'Team B', 'INCOMPLETE', $1)
           RETURNING installation_id::text`,
          [pmId]
        )
      ).rows[0].installation_id;

      // 17a: Cancellation requires non-empty reason
      await expectPgError(
        client,
        `UPDATE public.installations
            SET installation_status = 'CANCELLED', cancelled_by = $1, cancellation_reason = '   '
          WHERE installation_id = $2`,
        [pmId, instB],
        'P0001'
      );

      // 17b: Valid cancellation of instB
      await client.query(
        `UPDATE public.installations
            SET installation_status = 'CANCELLED', cancelled_by = $1, cancellation_reason = 'Scope merged into Team A'
          WHERE installation_id = $2`,
        [pmId, instB]
      );

      // Cancelled installation is immutable (42501)
      await expectPgError(
        client,
        `UPDATE public.installations SET team_details = 'Tamper' WHERE installation_id = $1`,
        [instB],
        '42501'
      );

      // Complete instA as PM
      await client.query(
        `UPDATE public.installations SET installation_status = 'COMPLETED' WHERE installation_id = $1`,
        [instA]
      );

      // 15: PM cannot verify installation (42501)
      await expectPgError(
        client,
        `UPDATE public.installations SET verified_by = $1 WHERE installation_id = $2`,
        [pmId, instA],
        '42501'
      );

      // 18a: Invoice creation blocked before OWNER verification (P0001)
      await setActor(client, accountsId);
      await expectPgError(
        client,
        `INSERT INTO public.invoices (
           project_id, quotation_id, invoice_number, invoice_date,
           subtotal, tax_rate, tax_amount, total_amount, issued_by,
           currency_code, tax_enabled, tax_name
         ) VALUES (
           11, $1, 'SBL-INV-900010', '2026-12-18',
           $2, $3, $4, $5, $6,
           $7, $8, $9
         )`,
        [
          project11Quotation.quotation_id,
          project11Quotation.subtotal,
          project11Quotation.tax_rate,
          project11Quotation.tax_amount,
          project11Quotation.total_amount,
          accountsId,
          project11Quotation.currency_code,
          project11Quotation.tax_enabled,
          project11Quotation.tax_name,
        ],
        'P0001',
        /OWNER-verified/i
      );

      // 16: OWNER verifies instA (cancelled instB is ignored); verified installation is immutable
      await setActor(client, ownerId);
      const verRes = await client.query(
        `UPDATE public.installations
            SET verified_by = $1
          WHERE installation_id = $2
          RETURNING verified_at`,
        [ownerId, instA]
      );
      assert.ok(verRes.rows[0].verified_at);

      await expectPgError(
        client,
        `UPDATE public.installations SET team_details = 'Post-verify edit' WHERE installation_id = $1`,
        [instA],
        '42501'
      );

      // 20a-pre: Project completion blocked when invoice is missing (P0001)
      await setActor(client, ownerId);
      await expectPgError(
        client,
        `SELECT public.change_project_status(
           11,
           $1,
           'COMPLETED',
           'E2E completion test'
         )`,
        [ownerId],
        'P0001',
        /Invoice not found/i
      );

      // 18b: Invoice creation now succeeds
      await setActor(client, accountsId);
      const invRes = await client.query(
        `INSERT INTO public.invoices (
           project_id, quotation_id, invoice_number, invoice_date,
           subtotal, tax_rate, tax_amount, total_amount, issued_by,
           currency_code, tax_enabled, tax_name
         ) VALUES (
           11, $1, 'SBL-INV-900011', '2026-12-18',
           $2, $3, $4, $5, $6,
           $7, $8, $9
         )
         RETURNING invoice_id::text, advance_paid, balance_amount`,
        [
          project11Quotation.quotation_id,
          project11Quotation.subtotal,
          project11Quotation.tax_rate,
          project11Quotation.tax_amount,
          project11Quotation.total_amount,
          accountsId,
          project11Quotation.currency_code,
          project11Quotation.tax_enabled,
          project11Quotation.tax_name,
        ]
      );
      const invoiceId = invRes.rows[0].invoice_id;
      assert.strictEqual(invRes.rows[0].advance_paid, '5400.00');
      assert.strictEqual(invRes.rows[0].balance_amount, '12600.00');

      // 20a: Project completion blocked while balance_amount > 0 (P0001)
      await setActor(client, ownerId);
      await expectPgError(
        client,
        `SELECT public.change_project_status(
           11,
           $1,
           'COMPLETED',
           'E2E completion test'
         )`,
        [ownerId],
        'P0001',
        /Full payment has not been received/i
      );

      // 20a-inst: Project completion blocked if a new INCOMPLETE installation is added after invoice issuance
      await client.query('SAVEPOINT incomplete_inst_completion_check');
      await setActor(client, pmId);
      await client.query(
        `INSERT INTO public.installations (
           project_id, installation_date, team_details, installation_status, recorded_by
         ) VALUES (11, '2026-12-20', 'Team C', 'INCOMPLETE', $1)`,
        [pmId]
      );
      await setActor(client, ownerId);
      await expectPgError(
        client,
        `SELECT public.change_project_status(
           11,
           $1,
           'COMPLETED',
           'E2E completion test'
         )`,
        [ownerId],
        'P0001',
        /All applicable installations must be completed and OWNER-verified/i
      );
      await client.query('ROLLBACK TO SAVEPOINT incomplete_inst_completion_check');
      await client.query('RELEASE SAVEPOINT incomplete_inst_completion_check');

      // 19a: Post-invoice payment without invoice_id is rejected (P0001)
      await setActor(client, accountsId);
      await expectPgError(
        client,
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900031', 'FINAL', 12600.00, 'CASH', $1, $2::uuid, 'LKR')`,
        [accountsId, crypto.randomUUID()],
        'P0001',
        /must reference project invoice/i
      );

      // 19b: Post-invoice FINAL payment exceeding balance is rejected (P0001)
      await expectPgError(
        client,
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, $1, 'SBL-PAY-900032', 'FINAL', 12600.01, 'CASH', $2, $3::uuid, 'LKR')`,
        [invoiceId, accountsId, crypto.randomUUID()],
        'P0001',
        /exceeds the allowed total amount/i
      );

      // 19c: Valid FINAL payment reconciles invoice balance to 0.00
      await client.query(
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, $1, 'SBL-PAY-900033', 'FINAL', 12600.00, 'BANK_TRANSFER', $2, $3::uuid, 'LKR')`,
        [invoiceId, accountsId, crypto.randomUUID()]
      );

      const balCheck = await client.query(
        `SELECT advance_paid, balance_amount FROM public.invoices WHERE invoice_id = $1`,
        [invoiceId]
      );
      assert.strictEqual(balCheck.rows[0].advance_paid, '5400.00');
      assert.strictEqual(balCheck.rows[0].balance_amount, '0.00');

      // 20b: Project completion now succeeds with 1 COMPLETED+verified and 1 CANCELLED installation
      const instSummary = await client.query(
        `SELECT installation_id::text, installation_status, verified_by::text, verified_at, cancelled_by::text, cancelled_at, cancellation_reason
           FROM public.installations
          WHERE project_id = 11
          ORDER BY installation_id ASC`
      );
      const completedVerified = instSummary.rows.filter(
        (r) => r.installation_status === 'COMPLETED' && r.verified_by === ownerId && r.verified_at !== null
      );
      const cancelledRows = instSummary.rows.filter(
        (r) => r.installation_status === 'CANCELLED' && r.cancelled_by === pmId && r.cancelled_at !== null && r.cancellation_reason === 'Scope merged into Team A'
      );
      assert.strictEqual(completedVerified.length, 1);
      assert.strictEqual(cancelledRows.length, 1);

      await setActor(client, ownerId);
      await client.query(
        `SELECT public.change_project_status(
           11,
           $1,
           'COMPLETED',
           'E2E completion test'
         )`,
        [ownerId]
      );
      // Note: check_project_completion()'s defensive `v_paid_amount > v_total_amount` branch
      // cannot be reached by signboard_app without bypassing triggers/constraints, because
      // check_payment_limit(), sync_invoice_payment_totals(), guard_invoice_insert(),
      // guard_invoice_update(), and prevent_payment_mutation() prevent overpaid states.
      const compCheck = await client.query(
        `SELECT project_status, completed_at FROM public.projects WHERE project_id = 11`
      );
      assert.strictEqual(compCheck.rows[0].project_status, 'COMPLETED');
      assert.ok(compCheck.rows[0].completed_at !== null, 'completed_at must be set on completion');

      const statusHistoryCheck = await client.query(
        `SELECT change_type, old_project_status, new_project_status, changed_by::text
           FROM public.project_status_history
          WHERE project_id = 11
            AND change_type = 'PROJECT_COMPLETED'
          ORDER BY history_id DESC
          LIMIT 1`
      );
      assert.strictEqual(statusHistoryCheck.rows.length, 1);
      assert.strictEqual(statusHistoryCheck.rows[0].old_project_status, 'ACTIVE');
      assert.strictEqual(statusHistoryCheck.rows[0].new_project_status, 'COMPLETED');
      assert.strictEqual(statusHistoryCheck.rows[0].changed_by, ownerId);
    });
  });

  it('Test 21: Actual two-client concurrency and multi-row INSERT atomicity', async () => {
    // 21a: Multi-row INSERT exceeding limit: BEFORE INSERT trigger check_payment_limit()
    // sees row 1 (10000.00) via VOLATILE get_project_effective_paid_total() when evaluating
    // row 2 (10000.00) and rejects the entire statement atomically.
    await withRolledBackTx(async (client) => {
      await setActor(client, accountsId);
      await expectPgError(
        client,
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES
           (11, NULL, 'SBL-PAY-900040', 'ADVANCE', 10000.00, 'CASH', $1, $2::uuid, 'LKR'),
           (11, NULL, 'SBL-PAY-900041', 'ADVANCE', 10000.00, 'CASH', $1, $3::uuid, 'LKR')`,
        [accountsId, crypto.randomUUID(), crypto.randomUUID()],
        'P0001',
        /Payment exceeds the allowed total amount \(18000\.00\)\./
      );
    });

    // 21b: Two separate PostgreSQL clients racing on Project 11's FOR UPDATE lock
    let clientA = null;
    let clientB = null;
    let observer = null;
    let txA = false;
    let txB = false;
    let clientBPromise = null;

    try {
      clientA = await db.connect();
      clientB = await db.connect();
      observer = await db.connect();

      await assertDisposableDb(clientA);
      await assertDisposableDb(clientB);
      await assertDisposableDb(observer);

      const pidB = (await clientB.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

      await clientA.query('BEGIN');
      txA = true;
      await setActor(clientA, accountsId);
      await clientA.query(
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900042', 'ADVANCE', 12000.00, 'CASH', $1, $2::uuid, 'LKR')`,
        [accountsId, crypto.randomUUID()]
      );

      await clientB.query('BEGIN');
      txB = true;
      await setActor(clientB, accountsId);

      let clientBResolvedAt = 0;
      clientBPromise = clientB
        .query(
          `INSERT INTO public.payments (
             project_id, invoice_id, payment_number, payment_type, amount,
             payment_method, received_by, idempotency_key, currency_code
           ) VALUES (11, NULL, 'SBL-PAY-900043', 'ADVANCE', 10000.00, 'CASH', $1, $2::uuid, 'LKR')`,
          [accountsId, crypto.randomUUID()]
        )
        .then((res) => {
          clientBResolvedAt = Date.now();
          return res;
        });
      // Prevent premature unhandledRejection if clientB rejects before being awaited
      clientBPromise.catch(() => {});

      // Deterministically wait until PostgreSQL reports clientB is blocked on a Lock
      let isBlockedOnLock = false;
      const deadline = Date.now() + 5000;
      while (!isBlockedOnLock && Date.now() < deadline) {
        const statRes = await observer.query(
          `SELECT state, wait_event_type
             FROM pg_stat_activity
            WHERE pid = $1`,
          [pidB]
        );
        const row = statRes.rows[0];
        if (row && row.state === 'active' && row.wait_event_type === 'Lock') {
          isBlockedOnLock = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      assert.strictEqual(
        isBlockedOnLock,
        true,
        'Client B must enter PostgreSQL Lock wait on Project 11 FOR UPDATE held by Client A'
      );
      assert.strictEqual(
        clientBResolvedAt,
        0,
        'Client B must remain blocked until Client A releases the lock'
      );

      const rollbackTime = Date.now();
      await clientA.query('ROLLBACK');
      txA = false;

      // Once Client A rolls back, Client B unblocks and completes without leaving committed data
      await clientBPromise;
      assert.ok(
        clientBResolvedAt >= rollbackTime - 5,
        'Client B must only unblock after Client A releases the project lock'
      );

      await clientB.query('ROLLBACK');
      txB = false;
    } finally {
      let releaseErrorA;
      let releaseErrorB;

      if (clientA && txA) {
        try {
          await clientA.query('ROLLBACK');
          txA = false;
        } catch (err) {
          releaseErrorA = err;
        }
      }
      if (clientBPromise) {
        try {
          await clientBPromise;
        } catch (_err) {
          // ignore so original test error is not masked
        }
      }
      if (clientB && txB) {
        try {
          await clientB.query('ROLLBACK');
          txB = false;
        } catch (err) {
          releaseErrorB = err;
        }
      }
      if (clientA) clientA.release(releaseErrorA);
      if (clientB) clientB.release(releaseErrorB);
      if (observer) observer.release();
    }
  });

  it('Test 22: Role/permission restrictions and signboard_app least-privilege ACLs', async () => {
    await withRolledBackTx(async (client) => {
      // PM cannot insert payments (42501)
      await setActor(client, pmId);
      await expectPgError(
        client,
        `INSERT INTO public.payments (
           project_id, invoice_id, payment_number, payment_type, amount,
           payment_method, received_by, idempotency_key, currency_code
         ) VALUES (11, NULL, 'SBL-PAY-900050', 'ADVANCE', 100.00, 'CASH', $1, $2::uuid, 'LKR')`,
        [pmId, crypto.randomUUID()],
        '42501'
      );

      // PM cannot insert invoices (42501)
      await expectPgError(
        client,
        `INSERT INTO public.invoices (
           project_id, quotation_id, invoice_number, invoice_date,
           subtotal, tax_rate, tax_amount, total_amount, issued_by,
           currency_code, tax_enabled, tax_name
         ) VALUES (
           11, $1, 'SBL-INV-900050', '2026-12-18',
           $2, $3, $4, $5, $6,
           $7, $8, $9
         )`,
        [
          project11Quotation.quotation_id,
          project11Quotation.subtotal,
          project11Quotation.tax_rate,
          project11Quotation.tax_amount,
          project11Quotation.total_amount,
          pmId,
          project11Quotation.currency_code,
          project11Quotation.tax_enabled,
          project11Quotation.tax_name,
        ],
        '42501'
      );

      // ACCOUNTS cannot verify installations (42501)
      await insertQualityCheckPass(client, 11, pmId);
      const instId = (
        await client.query(
          `INSERT INTO public.installations (
             project_id, installation_date, team_details, installation_status, recorded_by
           ) VALUES (11, '2026-12-18', 'Team ACL', 'INCOMPLETE', $1)
           RETURNING installation_id::text`,
          [pmId]
        )
      ).rows[0].installation_id;
      await client.query(
        `UPDATE public.installations SET installation_status = 'COMPLETED' WHERE installation_id = $1`,
        [instId]
      );

      await setActor(client, accountsId);
      await expectPgError(
        client,
        `UPDATE public.installations SET verified_by = $1 WHERE installation_id = $2`,
        [accountsId, instId],
        '42501'
      );

      // signboard_app cannot UPDATE or DELETE payments or invoices (ACL 42501)
      await expectPgError(
        client,
        `UPDATE public.payments SET amount = 1 WHERE project_id = 11`,
        [],
        '42501'
      );
      await expectPgError(
        client,
        `DELETE FROM public.payments WHERE project_id = 11`,
        [],
        '42501'
      );
      await expectPgError(
        client,
        `UPDATE public.invoices SET total_amount = 1 WHERE project_id = 11`,
        [],
        '42501'
      );
      await expectPgError(
        client,
        `DELETE FROM public.invoices WHERE project_id = 11`,
        [],
        '42501'
      );

      // signboard_app cannot directly UPDATE projects.project_status (ACL 42501)
      await setActor(client, ownerId);
      await expectPgError(
        client,
        `UPDATE public.projects SET project_status = 'COMPLETED' WHERE project_id = 11`,
        [],
        '42501'
      );

      // Authenticated PM session actor cannot spoof OWNER ID via change_project_status() (42501)
      await setActor(client, pmId);
      await expectPgError(
        client,
        `SELECT public.change_project_status(
           11,
           $1,
           'CANCELLED',
           'Spoofed actor attempt'
         )`,
        [ownerId],
        '42501',
        /Trusted session actor/i
      );

      const spoofProjCheck = await client.query(
        `SELECT project_status FROM public.projects WHERE project_id = 11`
      );
      assert.strictEqual(spoofProjCheck.rows[0].project_status, 'ACTIVE');

      const spoofHistoryCheck = await client.query(
        `SELECT COUNT(*)::int AS cnt
           FROM public.project_status_history
          WHERE project_id = 11
            AND change_reason = 'Spoofed actor attempt'`
      );
      assert.strictEqual(spoofHistoryCheck.rows[0].cnt, 0);

      // signboard_app cannot execute internal reconcile_invoice_payment_totals() (42501)
      await expectPgError(
        client,
        `SELECT public.reconcile_invoice_payment_totals(11)`,
        [],
        '42501'
      );
    });
  });
});
