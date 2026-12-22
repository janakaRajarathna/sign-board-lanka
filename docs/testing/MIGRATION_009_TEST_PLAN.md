# Migration 009 – Budget Security & Workflow Hardening Test Plan

## 1. Purpose & Scope

Migration 009 (`database/migrations/009_budget_security_workflow_hardening.sql`) remediates the Budget Management Phase 2 security audit findings without altering or backfilling any existing table data:

- **B-01:** Hardens `public.check_design_approval()` (`SECURITY INVOKER`, `SET search_path = pg_catalog, public, pg_temp`, explicit `public.design_versions`).
- **B-02:** Hardens `public.check_budget_owner()` (`SECURITY INVOKER`, `SET search_path = pg_catalog, public, pg_temp`, explicit `public.users` and `public.roles`).
- **D-01:** Hardens `public.check_budget_workflow_transition()` with NULL-safe role authorization, `DRAFT -> DRAFT` actor/preparer enforcement, `DRAFT -> PENDING` preparer and non-empty `budget_items` enforcement, immutable field protection (`budget_id`, `created_at`, `project_id`, `design_id`, `version_number`, `prepared_by`), `PENDING` `budget_notes` and submission metadata immutability, cross-state metadata checks, and a defensive rejection of unsupported legacy states.
- **A-01:** Creates partial unique index `public.uq_budgets_one_active_per_project` on `public.budgets (project_id) WHERE approval_status IN ('DRAFT', 'PENDING', 'APPROVED')` after verifying no duplicate active budgets exist and checking any existing index definition via PostgreSQL catalog tables, including live/ready/valid/immediate state and exclusion status.

Companion application hardening (applied separately in Node.js):
- **G-01:** Mandatory `actor` parameter (`{ userId, role }`) on `budgetService.listEligibleProjectsForBudget(actor)` and `budgetService.getBudgetDetails(budgetId, actor)`.
- **E-01:** Unbounded `BigInt` scaled-cents summation for `budget_items.total_cost` (`NUMERIC(14,2)`) in both budget detail and list aggregates, returning exact `totalCostDecimal` alongside the legacy numeric `totalCost`.

---

## 2. Prerequisites & Safety Rules

1. **Disposable Database ONLY:** All database migration tests and SQL verification scripts MUST target the dedicated disposable database `sign_board_lanka_erp_test_007` (never `sign_board_lanka_erp`).
2. **Pre-Migration Backup:** Before any future approved migration run, capture and verify a `pg_dump -Fc` backup and save `pg_get_functiondef()` outputs for `check_design_approval()`, `check_budget_owner()`, and `check_budget_workflow_transition()`.
3. **Authorized Role:** Migration 009 MUST be executed by the schema owner / DBA (`postgres`), never by `signboard_app`.
4. **Trigger Dependencies:** Migration 009 requires `budget_design_approval_trigger -> public.check_design_approval()`, `budget_owner_approval_trigger -> public.check_budget_owner()`, and `budget_workflow_transition_trigger -> public.check_budget_workflow_transition()` on `public.budgets`. The design/owner triggers are baseline dependencies; the workflow trigger is a required D-01 dependency. The migration aborts if any is missing, disabled (`tgenabled <> 'O'`), attached to the wrong schema/table, linked to the wrong function OID/name, or has an unexpected timing/event mask (must have exact `tgtype = 23`, i.e. `BEFORE ROW INSERT OR UPDATE` with no additional event bits). The exact `UPDATE OF` column sets are verified via `pg_trigger.tgattr` / `pg_attribute.attnum`: design trigger `design_id`, `project_id`; owner trigger `approval_status`, `approved_by` (catalog sort order); workflow trigger has no `UPDATE OF` columns. The existing `prevent_approved_budget_changes_trigger -> public.prevent_approved_budget_changes()` must also remain enabled with exact `tgtype = 27` (`BEFORE ROW UPDATE OR DELETE`) and no `UPDATE OF` column restriction so approved-budget update/delete protection is not lost.
5. **Legacy State Check:** Migration 009 aborts if any budget has NULL or unsupported `approval_status`; it does not repair those rows. Supported states are `DRAFT`, `PENDING`, `APPROVED`, and `REJECTED`.
6. **Duplicate Check:** Confirm the read-only duplicate active budget query returns zero rows before applying Migration 009.
7. **No Automatic Execution:** Neither `009_budget_security_workflow_hardening.sql` nor `database/tests/009/*.sql` are executed during the implementation/code-verification phase.

---

## 2A. Actor Context Trust Boundary

`app.current_user_id` is a PostgreSQL custom setting populated by the application for the current transaction. The trigger validates that the value is numeric and that the referenced user is active and has the required role. This is an application-trusted context, not an independently authenticated database identity: a principal with arbitrary SQL execution under the shared `signboard_app` database role can generally set custom GUC values itself. Therefore:
- Do not expose arbitrary SQL execution to application users.
- Set the actor context only from the authenticated server-side session, inside the transaction, and reset/overwrite it for every request.
- Keep `signboard_app` credentials private and restrict direct database access.
- Treat the database trigger as a workflow/role consistency guard within the trusted application boundary, not as protection against compromise of the shared application DB credential.

---

## 3. Test Coverage

| Script / Suite | Type | Coverage |
| :--- | :--- | :--- |
| `database/tests/009/00_setup_disposable_fixtures.sql` | Privileged DBA SQL | Creates uniquely identifiable disposable fixtures (`m009-customer@test.local`, `SBL-M009-001` with `APPROVED` design v1, `SBL-M009-002` with `PENDING` design v1, and active PM assignments with `ended_at IS NULL`) using existing active `OWNER`, `ACCOUNTS`, and `PROJECT_MANAGER` users. Fails safely if any fixture already exists. |
| `database/tests/009/01_budget_triggers_security.sql` | Read-only SQL | Requires mandatory per-function baseline owners (`test.owner_check_design_approval`, `test.owner_check_budget_owner`, `test.owner_check_budget_workflow_transition`), always forbids `signboard_app` ownership, verifies `SECURITY INVOKER`, fixed `search_path` (`pg_catalog, public, pg_temp`), no `PUBLIC` or `signboard_app` `EXECUTE`, defensive `OLD.approval_status IS NULL` guard, NULL-safe OWNER/role checks, unsupported legacy-state rejection, zero NULL/unsupported status rows, all three required trigger mappings/enabled states/event masks, exact `tgtype = 23` event masks and catalog-based `UPDATE OF` column sets for design/owner triggers and no `UPDATE OF` columns on the workflow trigger, the approved-budget UPDATE/DELETE guard (`tgtype = 27`), and exact `uq_budgets_one_active_per_project` catalog verification with array-safe cast normalization. |
| `database/tests/009/02_budget_security_behavior.sql` | Rollback-only SQL (`signboard_app`) | Looks up DBA-created fixtures strictly by unique identifiers (no `INSERT` into `public.projects` or `public.users`), verifies zero pre-existing budgets, then runs `pg_temp.design_versions` spoof (`B-01`), `INSERT`/`UPDATE` `NULL` `approval_status` exact-message tests (`D-01`), `pg_temp.users`/`roles` spoof (`B-02`), conditional inactive `OWNER` rejection (`D-01`), duplicate active budget `23505` (`A-01`), `DRAFT -> DRAFT` without actor / conditional non-preparer `ACCOUNTS` / cross-state metadata, empty `DRAFT -> PENDING`, independent immutable-field checks (`budget_id`, `created_at`, `project_id`, `design_id`, `version_number`, `prepared_by`), `PENDING` `budget_notes`/metadata tampering, valid `DRAFT -> PENDING`, valid `OWNER` approve/reject, superseding `REJECTED` budget with v2, approved-budget DELETE rejection, and conditional legacy checks (Tests 13–14). The script requires `current_user = 'signboard_app'` and checks expected SQLSTATE/error messages rather than treating arbitrary exceptions as successful rejection. Ends with `ROLLBACK`. |
| `database/tests/009/03_cleanup_disposable_fixtures.sql` | Privileged DBA SQL | Targets only exact Migration 009 fixture identifiers, rejects ambiguity or unrelated child rows, respects FK dependencies and Migration 003 immutability triggers (`design_history` / `APPROVED` `design_versions`), and aborts without disabling triggers if immutable rows require a disposable-DB backup restore. |
| `tests/services/budgetService.test.js` | Mocked Node.js | Mandatory actor negative tests (`undefined`, `null`, `{}`, invalid `userId`, `PROJECT_MANAGER`, unknown role) before `budgetId` parsing (`G-01`); `NUMERIC(14,2)` detail-item boundary sums, unbounded list aggregate precision (`totalCostDecimal`), and invalid DB decimal rejection including JS `Number` inputs (`500`) (`E-01`); existing API compatibility. |
| `tests/services/budgetPhase2Service.test.js` | Mocked Node.js | Mandatory actor negative tests on `listEligibleProjectsForBudget(actor)` (`G-01`) and Stage 4 filtering. |
| `tests/controllers/budgetController.test.js` / `tests/integration/budgetsRoutes.test.js` | Mocked Node.js | Controller passes `{ userId, role }` from session; route auth/CSRF/role guards unchanged. |

### Conditional Legacy Tests & `SKIP` Conditions (`02_budget_security_behavior.sql`)
- **Test 13 (Legacy `APPROVED` immutability):** Selects an existing row where `approval_status = 'APPROVED' AND submitted_by IS NULL`. Verifies updates are rejected. Emits `SKIP` if no such row exists in the target disposable DB.
- **Test 14 (Legacy empty `PENDING` rejection):** Selects an existing row where `approval_status = 'PENDING' AND submitted_by IS NOT NULL AND submitted_at IS NOT NULL` and zero `budget_items`. Verifies `OWNER` can still transition it to `REJECTED` (inside the rollback-only transaction). Emits `SKIP` if no such row exists. Never updates or repairs legacy metadata.

### Expected Migration 009 Precondition Failure Cases
- Missing required function `public.check_design_approval()`, `public.check_budget_owner()`, or `public.check_budget_workflow_transition()`.
- Missing required trigger `budget_design_approval_trigger`, `budget_owner_approval_trigger`, or `budget_workflow_transition_trigger` on `public.budgets`, or missing/disabled/misconfigured `prevent_approved_budget_changes_trigger`.
- Any required trigger disabled (`tgenabled <> 'O'`), linked to a different function OID/schema/name, or configured with any event mask other than exact `tgtype = 23` (`BEFORE ROW INSERT OR UPDATE`); design/owner trigger `UPDATE OF` column sets must match exactly (`design_id, project_id` and `approval_status, approved_by` respectively), and workflow trigger must have no `UPDATE OF` columns.
- Any existing `public.budgets` row has `approval_status IS NULL`; Migration 009 aborts without changing or repairing those rows. The workflow trigger also contains a defensive OLD-NULL rejection guard.
- Any existing `public.budgets` row has an `approval_status` outside `DRAFT`, `PENDING`, `APPROVED`, or `REJECTED`; Migration 009 aborts and the replacement workflow function rejects unsupported legacy states defensively.
- Duplicate active (`DRAFT`, `PENDING`, `APPROVED`) budgets for any `project_id`.
- Existing `public.uq_budgets_one_active_per_project` relation with incompatible `relkind`, table, access method, uniqueness, validity, readiness, key column, or predicate.

---

## 4. Approved Future Execution Order (Disposable DB Only)

1. Verify `current_database() = 'sign_board_lanka_erp_test_007'` and take a verified backup.
2. Verify baseline triggers and capture pre-migration function owners (read-only):
   ```sql
   SELECT p.proname, pg_get_userbyid(p.proowner) AS owner_name
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname IN (
       'check_design_approval',
       'check_budget_owner',
       'check_budget_workflow_transition'
     )
     AND p.pronargs = 0
   ORDER BY p.proname;
   ```
   ```sql
   SELECT t.tgname, t.tgenabled, t.tgtype, fn_ns.nspname || '.' || p.proname AS fn,
          pg_get_triggerdef(t.oid) AS trigger_def
   FROM pg_trigger t
   JOIN pg_class tbl ON tbl.oid = t.tgrelid
   JOIN pg_namespace tn ON tn.oid = tbl.relnamespace
   JOIN pg_proc p ON p.oid = t.tgfoid
   JOIN pg_namespace fn_ns ON fn_ns.oid = p.pronamespace
   WHERE tn.nspname = 'public'
     AND tbl.relname = 'budgets'
     AND NOT t.tgisinternal
     AND t.tgname IN ('budget_design_approval_trigger', 'budget_owner_approval_trigger', 'budget_workflow_transition_trigger')
   ORDER BY t.tgname;
   ```
3. Execute `psql -U postgres -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/migrations/009_budget_security_workflow_hardening.sql`.
4. Execute `01_budget_triggers_security.sql` with the captured per-function baseline owners set in the session (required; script fails if any setting is omitted):
   ```sql
   SET test.owner_check_design_approval = '<owner_from_step_2>';
   SET test.owner_check_budget_owner = '<owner_from_step_2>';
   SET test.owner_check_budget_workflow_transition = '<owner_from_step_2>';
   \i database/tests/009/01_budget_triggers_security.sql
   ```
5. Execute `00_setup_disposable_fixtures.sql` as DBA (`postgres`) against `sign_board_lanka_erp_test_007` only (committed fixtures; verifies DB name and refuses `signboard_app`):
   ```powershell
   psql -U postgres -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/tests/009/00_setup_disposable_fixtures.sql
   ```
6. Execute `02_budget_security_behavior.sql` as `signboard_app` against `sign_board_lanka_erp_test_007` only (ends with `ROLLBACK`):
   ```powershell
   psql -U signboard_app -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/tests/009/02_budget_security_behavior.sql
   ```
   > **Note:** `ROLLBACK` inside `02_budget_security_behavior.sql` rolls back only the budget test mutations executed during that script; it does **not** remove the separately committed fixtures created by `00_setup_disposable_fixtures.sql`.
7. Cleanup (DBA only, `sign_board_lanka_erp_test_007` only):
   ```powershell
   psql -U postgres -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/tests/009/03_cleanup_disposable_fixtures.sql
   ```
   Because Migration 003 enforces immutability on `public.design_history` and `APPROVED` `public.design_versions`, `03_cleanup_disposable_fixtures.sql` aborts cleanly without disabling triggers whenever those immutable rows exist. Restore/recreate `sign_board_lanka_erp_test_007` from the pre-setup backup to return it to a pristine state.
8. Run the Node.js regression suite: `node --test tests/client/*.test.js tests/controllers/*.test.js tests/integration/*.test.js tests/middleware/*.test.js tests/services/*.test.js tests/validators/*.test.js tests/views/*.test.js`.

---

## 5. Rollback Considerations

Migration 009 is atomic (`BEGIN ... COMMIT`) and modifies no table data. To roll back after a commit:

1. Execute inside `BEGIN ... COMMIT` as `postgres`:
   ```sql
   DROP INDEX IF EXISTS public.uq_budgets_one_active_per_project;
   ```
2. Restore the saved pre-009 `CREATE OR REPLACE FUNCTION` definitions for:
   - `public.check_design_approval()`
   - `public.check_budget_owner()`
   - `public.check_budget_workflow_transition()` (also available in `database/migrations/002_budget_management_phase2.sql`)
3. Revert the Node.js changes in `src/services/budgetService.js`, `src/controllers/budgetController.js`, and corresponding tests if rolling back the application release.
