'use strict';

require('dotenv').config();

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');

const REQUIRED_DB = 'sign_board_lanka_erp_test_007';
const REQUIRED_USER = 'signboard_app';

if (process.env.ALLOW_DISPOSABLE_DB_E2E !== '1') {
  throw new Error('Refusing to run: set ALLOW_DISPOSABLE_DB_E2E=1 explicitly.');
}

if (process.env.PGDATABASE !== REQUIRED_DB) {
  throw new Error(`Refusing to run: PGDATABASE must be exactly ${REQUIRED_DB}.`);
}

if (process.env.PGUSER !== REQUIRED_USER) {
  throw new Error(`Refusing to run: PGUSER must be exactly ${REQUIRED_USER}.`);
}

for (const key of ['PGHOST', 'PGPORT', 'PGPASSWORD']) {
  if (!process.env[key]) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

const db = require('../src/config/database');
const quotationService = require('../src/services/quotationService');

const FIXTURE_PROJECT_ID = 10;
const FIXTURE_QUOTATION_ID = 2;

let actors;
let stage5Id;

async function assertDisposableDb(client) {
  const result = await client.query(`
    SELECT
      current_database() AS database_name,
      current_user AS current_role,
      session_user AS session_role
  `);

  const row = result.rows[0];

  assert.equal(row.database_name, REQUIRED_DB, 'Unexpected database.');
  assert.equal(row.current_role, REQUIRED_USER, 'Unexpected current role.');
  assert.equal(row.session_role, REQUIRED_USER, 'Unexpected session role.');
}

async function setActor(client, userId) {
  await client.query(
    `SELECT set_config('app.current_user_id', $1, true)`,
    [String(userId)]
  );
}

async function withRolledBackTx(fn) {
  const client = await db.connect();

  try {
    await assertDisposableDb(client);
    await client.query('BEGIN');

    return await fn(client);
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  }
}

async function expectPgError(client, queryFn, expectedCode = null) {
  await client.query('SAVEPOINT migration006_expected_error');

  let caught = null;

  try {
    await queryFn();
  } catch (error) {
    caught = error;
  }

  await client.query('ROLLBACK TO SAVEPOINT migration006_expected_error');
  await client.query('RELEASE SAVEPOINT migration006_expected_error');

  assert.ok(caught, 'Expected PostgreSQL to reject the operation.');

  if (expectedCode) {
    assert.equal(
      caught.code,
      expectedCode,
      `Unexpected PostgreSQL error: ${caught.message}`
    );
  }

  return caught;
}

async function insertTemporaryItem(client) {
  await client.query(
    `INSERT INTO public.quotation_items (
       quotation_id,
       item_name,
       description,
       quantity,
       unit_price,
       total_price
     )
     VALUES ($1, $2, $3, 1, 100.00, 100.00)`,
    [
      FIXTURE_QUOTATION_ID,
      'MIGRATION006_TEMPORARY_E2E_ITEM',
      'Temporary rollback-only test item',
    ]
  );

  await client.query(
    `UPDATE public.quotations
        SET subtotal = 100.00,
            tax_amount = CASE
              WHEN tax_enabled
              THEN ROUND(100.00 * COALESCE(tax_rate, 0) / 100, 2)
              ELSE 0.00
            END,
            total_amount = 100.00 + CASE
              WHEN tax_enabled
              THEN ROUND(100.00 * COALESCE(tax_rate, 0) / 100, 2)
              ELSE 0.00
            END
      WHERE quotation_id = $1`,
    [FIXTURE_QUOTATION_ID]
  );
}

async function advanceQuotationToSent(client) {
  await setActor(client, actors.accounts);

  await insertTemporaryItem(client);

  await client.query(
    `UPDATE public.quotations
        SET quotation_status = 'PENDING',
            submitted_by = $1,
            submitted_at = CURRENT_TIMESTAMP
      WHERE quotation_id = $2`,
    [actors.accounts, FIXTURE_QUOTATION_ID]
  );

  await setActor(client, actors.owner);

  await client.query(
    `UPDATE public.quotations
        SET quotation_status = 'APPROVED',
            approved_by = $1,
            approved_at = CURRENT_TIMESTAMP
      WHERE quotation_id = $2`,
    [actors.owner, FIXTURE_QUOTATION_ID]
  );

  await client.query(
    `UPDATE public.quotations
        SET quotation_status = 'SENT',
            sent_at = CURRENT_TIMESTAMP
      WHERE quotation_id = $1`,
    [FIXTURE_QUOTATION_ID]
  );
}

async function acceptSentQuotation(client) {
  await setActor(client, actors.owner);

  await client.query(
    `UPDATE public.quotations
        SET quotation_status = 'ACCEPTED',
            accepted_at = CURRENT_TIMESTAMP,
            customer_decision_source = 'PHONE',
            customer_decision_received_at = CURRENT_TIMESTAMP - INTERVAL '1 minute',
            customer_decision_recorded_at = CURRENT_TIMESTAMP,
            customer_decision_recorded_by = $1,
            customer_decision_notes = 'Migration 006 E2E acceptance test'
      WHERE quotation_id = $2`,
    [actors.owner, FIXTURE_QUOTATION_ID]
  );

  await client.query(
    `SELECT public.change_project_stage($1, $2, $3, FALSE, $4)`,
    [
      FIXTURE_PROJECT_ID,
      actors.owner,
      stage5Id,
      'Migration 006 E2E acceptance test',
    ]
  );
}

before(async () => {
  const client = await db.connect();

  try {
    await assertDisposableDb(client);

    const usersResult = await client.query(`
      SELECT u.user_id, r.role_name
      FROM public.users u
      JOIN public.roles r ON r.role_id = u.role_id
      WHERE u.is_active = TRUE
        AND r.role_name IN ('OWNER', 'ACCOUNTS', 'PROJECT_MANAGER')
      ORDER BY u.user_id
    `);

    actors = {};

    for (const row of usersResult.rows) {
      const role = row.role_name;

      if (!actors[role.toLowerCase()]) {
        actors[role.toLowerCase()] = Number(row.user_id);
      }
    }

    assert.ok(actors.owner, 'Active OWNER fixture not found.');
    assert.ok(actors.accounts, 'Active ACCOUNTS fixture not found.');
    assert.ok(actors.project_manager, 'Active PROJECT_MANAGER fixture not found.');

    const fixtureResult = await client.query(
      `SELECT
         q.quotation_id,
         q.project_id,
         q.quotation_status,
         q.quotation_number,
         p.project_status,
         ps.stage_order,
         b.approval_status,
         (
           SELECT COUNT(*)::int
           FROM public.quotation_items qi
           WHERE qi.quotation_id = q.quotation_id
         ) AS item_count
       FROM public.quotations q
       JOIN public.projects p ON p.project_id = q.project_id
       JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
       JOIN public.budgets b ON b.budget_id = q.budget_id
       WHERE q.quotation_id = $1
         AND q.project_id = $2`,
      [FIXTURE_QUOTATION_ID, FIXTURE_PROJECT_ID]
    );

    assert.equal(fixtureResult.rowCount, 1, 'Expected quotation fixture not found.');

    const fixture = fixtureResult.rows[0];

    assert.equal(fixture.quotation_status, 'DRAFT');
    assert.equal(fixture.project_status, 'ACTIVE');
    assert.equal(Number(fixture.stage_order), 4);
    assert.equal(fixture.approval_status, 'APPROVED');
    assert.equal(Number(fixture.item_count), 0);

    const stageResult = await client.query(
      `SELECT stage_id
       FROM public.project_stages
       WHERE stage_order = 5
         AND stage_name = 'ADVANCE_PAYMENT'
         AND is_active = TRUE`
    );

    assert.equal(stageResult.rowCount, 1, 'Active Stage 5 not found.');
    stage5Id = Number(stageResult.rows[0].stage_id);

    console.log('Migration 006 E2E fixtures verified.');
    console.log(`Project: ${FIXTURE_PROJECT_ID}`);
    console.log(`Quotation: ${FIXTURE_QUOTATION_ID}`);
    console.log(`OWNER: ${actors.owner}`);
    console.log(`ACCOUNTS: ${actors.accounts}`);
    console.log(`PROJECT_MANAGER: ${actors.project_manager}`);
  } finally {
    client.release();
  }
});

after(async () => {
  await db.end();
});

test('app role cannot directly execute workflow trigger function', async () => {
  await withRolledBackTx(async (client) => {
    const result = await client.query(`
      SELECT has_function_privilege(
        current_user,
        'public.check_quotation_workflow_transition()',
        'EXECUTE'
      ) AS can_execute
    `);

    assert.equal(result.rows[0].can_execute, false);
  });
});

test('quotation item trigger requires trusted active OWNER or ACCOUNTS actor', async () => {
  await withRolledBackTx(async (client) => {
    await client.query(
      `SELECT set_config('app.current_user_id', '', true)`
    );

    await expectPgError(
      client,
      () => insertTemporaryItem(client),
      '42501'
    );

    await setActor(client, actors.project_manager);

    await expectPgError(
      client,
      () => insertTemporaryItem(client),
      '42501'
    );
  });
});

test('quotation items can only be modified while quotation is DRAFT', async () => {
  await withRolledBackTx(async (client) => {
    await advanceQuotationToSent(client);
    await setActor(client, actors.owner);

    await expectPgError(
      client,
      () => client.query(
        `INSERT INTO public.quotation_items (
           quotation_id, item_name, quantity, unit_price, total_price
         )
         VALUES ($1, 'INVALID_SENT_ITEM', 1, 10, 10)`,
        [FIXTURE_QUOTATION_ID]
      ),
      '42501'
    );
  });
});

test('valid customer acceptance records metadata and advances Stage 4 to Stage 5', async () => {
  await withRolledBackTx(async (client) => {
    await advanceQuotationToSent(client);
    await acceptSentQuotation(client);

    const result = await client.query(
      `SELECT
         q.quotation_status,
         q.accepted_at,
         q.customer_decision_source,
         q.customer_decision_received_at,
         q.customer_decision_recorded_at,
         q.customer_decision_recorded_by,
         p.project_status,
         ps.stage_order,
         ps.stage_name
       FROM public.quotations q
       JOIN public.projects p ON p.project_id = q.project_id
       JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
       WHERE q.quotation_id = $1`,
      [FIXTURE_QUOTATION_ID]
    );

    const row = result.rows[0];

    assert.equal(row.quotation_status, 'ACCEPTED');
    assert.ok(row.accepted_at);
    assert.equal(row.customer_decision_source, 'PHONE');
    assert.ok(row.customer_decision_received_at);
    assert.ok(row.customer_decision_recorded_at);
    assert.equal(Number(row.customer_decision_recorded_by), actors.owner);
    assert.equal(row.project_status, 'ACTIVE');
    assert.equal(Number(row.stage_order), 5);
    assert.equal(row.stage_name, 'ADVANCE_PAYMENT');
  });
});

test('valid customer rejection records required metadata and keeps project at Stage 4', async () => {
  await withRolledBackTx(async (client) => {
    await advanceQuotationToSent(client);
    await setActor(client, actors.owner);

    await client.query(
      `UPDATE public.quotations
          SET quotation_status = 'REJECTED',
              customer_rejected_by = $1,
              customer_rejected_at = CURRENT_TIMESTAMP,
              customer_rejection_reason = 'Customer rejected the quotation in E2E test.',
              customer_decision_source = 'IN_PERSON',
              customer_decision_received_at = CURRENT_TIMESTAMP - INTERVAL '1 minute',
              customer_decision_recorded_at = CURRENT_TIMESTAMP,
              customer_decision_recorded_by = $1,
              customer_decision_notes = 'Migration 006 E2E rejection test'
        WHERE quotation_id = $2`,
      [actors.owner, FIXTURE_QUOTATION_ID]
    );

    const result = await client.query(
      `SELECT
         q.quotation_status,
         q.customer_rejected_by,
         q.customer_rejected_at,
         q.customer_rejection_reason,
         q.customer_decision_source,
         q.customer_decision_recorded_by,
         ps.stage_order
       FROM public.quotations q
       JOIN public.projects p ON p.project_id = q.project_id
       JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
       WHERE q.quotation_id = $1`,
      [FIXTURE_QUOTATION_ID]
    );

    const row = result.rows[0];

    assert.equal(row.quotation_status, 'REJECTED');
    assert.equal(Number(row.customer_rejected_by), actors.owner);
    assert.ok(row.customer_rejected_at);
    assert.ok(row.customer_rejection_reason);
    assert.equal(row.customer_decision_source, 'IN_PERSON');
    assert.equal(Number(row.customer_decision_recorded_by), actors.owner);
    assert.equal(Number(row.stage_order), 4);
  });
});

test('SENT to ACCEPTED without customer decision metadata is rejected', async () => {
  await withRolledBackTx(async (client) => {
    await advanceQuotationToSent(client);
    await setActor(client, actors.owner);

    await expectPgError(
      client,
      () => client.query(
        `UPDATE public.quotations
            SET quotation_status = 'ACCEPTED',
                accepted_at = CURRENT_TIMESTAMP
          WHERE quotation_id = $1`,
        [FIXTURE_QUOTATION_ID]
      )
    );

    const result = await client.query(
      `SELECT quotation_status
       FROM public.quotations
       WHERE quotation_id = $1`,
      [FIXTURE_QUOTATION_ID]
    );

    assert.equal(result.rows[0].quotation_status, 'SENT');
  });
});

test('SENT to REJECTED without customer rejection reason and metadata is rejected', async () => {
  await withRolledBackTx(async (client) => {
    await advanceQuotationToSent(client);
    await setActor(client, actors.owner);

    await expectPgError(
      client,
      () => client.query(
        `UPDATE public.quotations
            SET quotation_status = 'REJECTED'
          WHERE quotation_id = $1`,
        [FIXTURE_QUOTATION_ID]
      )
    );

    const result = await client.query(
      `SELECT quotation_status
       FROM public.quotations
       WHERE quotation_id = $1`,
      [FIXTURE_QUOTATION_ID]
    );

    assert.equal(result.rows[0].quotation_status, 'SENT');
  });
});

test('PROJECT_MANAGER cannot perform quotation workflow transition', async () => {
  await withRolledBackTx(async (client) => {
    await setActor(client, actors.project_manager);

    await expectPgError(
      client,
      () => client.query(
        `UPDATE public.quotations
            SET quotation_status = 'PENDING',
                submitted_by = $1,
                submitted_at = CURRENT_TIMESTAMP
          WHERE quotation_id = $2`,
        [actors.project_manager, FIXTURE_QUOTATION_ID]
      ),
      '42501'
    );

    const result = await client.query(
      `SELECT quotation_status
       FROM public.quotations
       WHERE quotation_id = $1`,
      [FIXTURE_QUOTATION_ID]
    );

    assert.equal(result.rows[0].quotation_status, 'DRAFT');
  });
});

test('ACCEPTED quotation cannot be modified again', async () => {
  await withRolledBackTx(async (client) => {
    await advanceQuotationToSent(client);
    await acceptSentQuotation(client);

    await expectPgError(
      client,
      () => client.query(
        `UPDATE public.quotations
            SET quotation_notes = 'Attempt to modify accepted quotation'
          WHERE quotation_id = $1`,
        [FIXTURE_QUOTATION_ID]
      )
    );

    const result = await client.query(
      `SELECT quotation_status
       FROM public.quotations
       WHERE quotation_id = $1`,
      [FIXTURE_QUOTATION_ID]
    );

    assert.equal(result.rows[0].quotation_status, 'ACCEPTED');
  });
});

test('invalid direct DRAFT to ACCEPTED transition is rejected', async () => {
  await withRolledBackTx(async (client) => {
    await setActor(client, actors.owner);

    await expectPgError(
      client,
      () => client.query(
        `UPDATE public.quotations
            SET quotation_status = 'ACCEPTED',
                accepted_at = CURRENT_TIMESTAMP,
                customer_decision_source = 'PHONE',
                customer_decision_received_at = CURRENT_TIMESTAMP,
                customer_decision_recorded_at = CURRENT_TIMESTAMP,
                customer_decision_recorded_by = $1
          WHERE quotation_id = $2`,
        [actors.owner, FIXTURE_QUOTATION_ID]
      )
    );

    const result = await client.query(
      `SELECT quotation_status
       FROM public.quotations
       WHERE quotation_id = $1`,
      [FIXTURE_QUOTATION_ID]
    );

    assert.equal(result.rows[0].quotation_status, 'DRAFT');
  });
});



async function readMigration006RollbackFixtureState() {
  const result = await db.query(
    `SELECT
       q.quotation_status,
       ps.stage_order,
       (
         SELECT COUNT(*)::int
         FROM public.quotation_items qi
         WHERE qi.quotation_id = q.quotation_id
       ) AS item_count,
       (
         SELECT COUNT(*)::int
         FROM public.quotation_history qh
         WHERE qh.quotation_id = q.quotation_id
       ) AS history_count,
       (
         SELECT COUNT(*)::int
         FROM public.finance_audit_history fah
         WHERE fah.entity_id = q.quotation_id::text
       ) AS audit_count
     FROM public.quotations q
     JOIN public.projects p ON p.project_id = q.project_id
     JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
     WHERE q.quotation_id = $1
       AND q.project_id = $2`,
    [FIXTURE_QUOTATION_ID, FIXTURE_PROJECT_ID]
  );

  assert.equal(result.rowCount, 1);

  const row = result.rows[0];

  return {
    quotationStatus: row.quotation_status,
    stageOrder: Number(row.stage_order),
    itemCount: Number(row.item_count),
    historyCount: Number(row.history_count),
    auditCount: Number(row.audit_count),
  };
}

async function runQuotationServiceWithInjectedAuditFailure(serviceCall) {
  const originalConnect = db.connect;
  let patchedClient = null;
  let originalClientQuery = null;
  let fixturePrepared = false;

  const observed = {
    decisionUpdate: false,
    stageTransitionExecuted: false,
    historyInserted: false,
    auditFailureInjected: false,
  };

  db.connect = async function (...args) {
    const client = await originalConnect.apply(db, args);

    patchedClient = client;
    originalClientQuery = client.query;

    client.query = async function (sql, params) {
      const statement =
        typeof sql === 'string'
          ? sql
          : (sql && typeof sql.text === 'string' ? sql.text : '');

      // Prepare the SENT fixture inside the service's own transaction.
      if (
        !fixturePrepared &&
        statement.includes("set_config('app.current_user_id'")
      ) {
        const result = await originalClientQuery.call(this, sql, params);

        fixturePrepared = true;
        await advanceQuotationToSent(this);

        return result;
      }

      // Force a failure only at the final audit insert.
      if (statement.includes('INSERT INTO public.finance_audit_history')) {
        observed.auditFailureInjected = true;
        throw new Error('MIGRATION006_E2E_FORCED_AUDIT_FAILURE');
      }

      const result = await originalClientQuery.call(this, sql, params);
      const normalized = statement.toUpperCase();

      if (
        normalized.includes("SET QUOTATION_STATUS = 'ACCEPTED'") ||
        normalized.includes("SET QUOTATION_STATUS = 'REJECTED'")
      ) {
        observed.decisionUpdate = true;
      }

      if (normalized.includes('CHANGE_PROJECT_STAGE')) {
        observed.stageTransitionExecuted = true;
      }

      if (normalized.includes('INSERT INTO PUBLIC.QUOTATION_HISTORY')) {
        observed.historyInserted = true;
      }

      return result;
    };

    return client;
  };

  try {
    await assert.rejects(() => serviceCall());
  } finally {
    db.connect = originalConnect;

    if (patchedClient && originalClientQuery) {
      patchedClient.query = originalClientQuery;
    }
  }

  assert.equal(fixturePrepared, true, 'SENT fixture was not prepared.');
  assert.equal(observed.decisionUpdate, true, 'Decision update was not reached.');
  assert.equal(observed.historyInserted, true, 'Quotation history insert was not reached.');
  assert.equal(observed.auditFailureInjected, true, 'Audit failure was not injected.');

  return observed;
}

test('service acceptance rolls back quotation, stage and history when audit insert fails', async () => {
  const before = await readMigration006RollbackFixtureState();

  assert.equal(before.quotationStatus, 'DRAFT');
  assert.equal(before.stageOrder, 4);
  assert.equal(before.itemCount, 0);

  const observed = await runQuotationServiceWithInjectedAuditFailure(
    () => quotationService.acceptQuotation({
      userId: actors.owner,
      role: 'OWNER',
      quotationId: FIXTURE_QUOTATION_ID,
      customerDecisionSource: 'PHONE',
      customerDecisionReceivedAt: '2026-12-10T14:30',
      customerDecisionNotes: 'Migration 006 service rollback acceptance test',
    })
  );

  assert.equal(observed.stageTransitionExecuted, true);

  const after = await readMigration006RollbackFixtureState();

  assert.deepEqual(
    after,
    before,
    'Acceptance transaction did not fully roll back.'
  );
});

test('service customer rejection rolls back quotation and history when audit insert fails', async () => {
  const before = await readMigration006RollbackFixtureState();

  assert.equal(before.quotationStatus, 'DRAFT');
  assert.equal(before.stageOrder, 4);
  assert.equal(before.itemCount, 0);

  const observed = await runQuotationServiceWithInjectedAuditFailure(
    () => quotationService.rejectQuotationByCustomer({
      userId: actors.owner,
      role: 'OWNER',
      quotationId: FIXTURE_QUOTATION_ID,
      customerDecisionSource: 'PHONE',
      customerDecisionReceivedAt: '2026-12-10T14:30',
      customerDecisionNotes: 'Migration 006 service rollback rejection test',
      customerRejectionReason: 'Migration 006 E2E forced audit failure test',
    })
  );

  assert.equal(observed.stageTransitionExecuted, false);

  const after = await readMigration006RollbackFixtureState();

  assert.deepEqual(
    after,
    before,
    'Customer rejection transaction did not fully roll back.'
  );
});
