# Migration 007 – Disposable Database Test Plan

## Scope & Target Artifacts
- **Migration SQL**: `database/migrations/007_invoice_payment_management.sql`
- **Permissions SQL**: `database/permissions/007_invoice_payment_permissions.sql`
- **Read-Only Verification Scripts**: `database/tests/007/01_pre_migration_baseline.sql` through `05_legacy_data_integrity.sql`
- **Application Regression Suite**: Node built-in test runner (`node --test tests/**/*.test.js`, no DB script in `package.json` currently)

---

## 1. Pre-Migration Backup & Recovery Plan
1. Before touching any database or running any test, take a verified custom-format dump of the live database `sign_board_lanka_erp` into `backups/` (e.g., `backups/pre_007_live_<YYYYMMDD_HHMMSS>.dump`).
2. Verify the backup file is non-empty and readable using `pg_restore --list <backup_file>` before proceeding.
3. Recovery procedure if a migration were ever applied to an unintended target: stop the Node application, drop/recreate or restore into a clean database via `pg_restore --clean --if-exists -d <target_db> <backup_file>`, and verify row counts against `01_pre_migration_baseline.sql`.

---

## 2. Test Database Isolation & Safety Safeguards
1. **Dedicated Disposable Target**: All Migration 007 testing MUST target a dedicated disposable database (e.g., `sign_board_lanka_erp_test_007`).
2. **Live Database Prohibition**: `sign_board_lanka_erp` MUST NEVER be targeted for test runs, restores, or unapproved migrations.
3. **Explicit Target Confirmation**: Every `psql` / `pg_restore` command MUST explicitly pass `-d sign_board_lanka_erp_test_007` (and `ON_ERROR_STOP=1`) and verify `SELECT current_database();` equals `sign_board_lanka_erp_test_007` before executing any DDL/DML.
4. **Backup Verification Gate**: Testing MUST NOT begin until the pre-migration backup is created and verified with `pg_restore --list`.
5. **No `.env` Fallback**: Never rely on `.env` `PGDATABASE` / `DATABASE_URL` defaults during SQL testing. Explicitly unset or override `PGDATABASE` in the shell if needed.
6. **No Destructive Cleanup of Unrelated Databases**: Cleanup only drops `sign_board_lanka_erp_test_007` when explicitly confirmed, never touching `sign_board_lanka_erp` or other databases.

---

## 3. Test Matrix

### Section 3.1 – Baseline Schema & Data Verification
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-BASE-01` | Positive | Disposable DB restored from verified live backup | Run `database/tests/007/01_pre_migration_baseline.sql` via `psql -v ON_ERROR_STOP=1` | Query completes with zero errors | `current_database() = 'sign_board_lanka_erp_test_007'`; `payment_reversals` and `project_production_approvals` are NULL (`to_regclass`); `payment_project_id_unique` exists on `payments`; `SBL-INV-TEST-002` exists with `tax_rate = 0.00`; `installations` only has `INCOMPLETE`/`COMPLETED` |

### Section 3.2 – Migration Execution Verification
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-MIG-01` | Positive | `M07-BASE-01` passed | Execute `007_invoice_payment_management.sql` then `007_invoice_payment_permissions.sql` as DBA (`postgres`) with `-v ON_ERROR_STOP=1` | Both transactions commit cleanly | Run `02_post_migration_schema.sql` & `04_post_migration_functions_triggers.sql`: all 2 new tables, new columns, constraints, indexes, 18 functions, and triggers exist |
| `M07-MIG-02` | Negative | Migration 007 already applied | Re-run `007_invoice_payment_management.sql` | Fails cleanly in precondition block and rolls back | Error `Migration 007 precondition failed: Migration 007 tables already exist`; no partial changes |
| `M07-MIG-03` | Negative | Disposable DB, connected as `signboard_app` | Attempt to execute `007_invoice_payment_management.sql` as `signboard_app` | Fails immediately on DDL/ownership | Transaction rolls back; schema unchanged |

### Section 3.3 – Permissions & `SECURITY DEFINER` Verification
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-PERM-01` | Positive | Migration 007 + Permissions 007 applied | Run `database/tests/007/03_post_migration_privileges.sql` | All privilege assertions match least-privilege design | `signboard_app` has `SELECT, INSERT` only on `invoices`, `payments`, `project_production_approvals`; no `UPDATE`/`DELETE` on any `invoices`/`payments` column; `signboard_function_owner` has `UPDATE (advance_paid, balance_amount)` only on `invoices` |
| `M07-PERM-02` | Positive | Migration 007 + Permissions 007 applied | Inspect `pg_proc` and `pg_roles`/`pg_auth_members` | All 18 functions owned by `signboard_function_owner`, `prosecdef = true`, `search_path = pg_catalog, public, pg_temp`, `PUBLIC` execute revoked | `signboard_app` has `EXECUTE` only on `get_project_effective_advance_total`, `get_project_effective_paid_total`, `change_project_stage`; `signboard_function_owner` is `NOLOGIN` and not granted to `signboard_app` |
| `M07-PERM-03` | Negative | Connected as `signboard_app` | Call `SELECT public.reconcile_invoice_payment_totals(1);` or any `guard_*()` trigger function | Rejected with `permission denied` | SQLSTATE `42501` |

### Section 3.4 – Invoice Creation & Immutability
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-INV-01` | Positive | Active project, `ACCEPTED` quotation, all applicable installations `COMPLETED` & OWNER-verified, `app.current_user_id` = active `ACCOUNTS`/`OWNER` | Allocate `SBL-INV-` via `next_finance_document_number('INVOICE')` and `INSERT INTO public.invoices` matching quotation totals/tax/currency | Invoice created | `invoice_status = 'ISSUED'`, `issued_at IS NOT NULL`, `advance_paid` & `balance_amount` reconciled |
| `M07-INV-02` | Negative | Same as `M07-INV-01`, but quotation is `SENT`/`APPROVED`/`REJECTED` | `INSERT INTO public.invoices` | Rejected | Error `Cannot create invoice: Quotation must be ACCEPTED first.` |
| `M07-INV-03` | Negative | Same as `M07-INV-01`, but an installation is `INCOMPLETE` or `COMPLETED` without `verified_by` | `INSERT INTO public.invoices` | Rejected | Error `all applicable installations must be completed and OWNER-verified` |
| `M07-INV-04` | Negative | Project already has 1 invoice | `INSERT` a second invoice for the same project | Rejected | `invoice_project_unique` violation (`23505`) |
| `M07-INV-05` | Negative | Issued invoice exists; connected as `signboard_app` (or `postgres` testing trigger) | `UPDATE public.invoices SET total_amount = 1` or `DELETE FROM public.invoices` | Rejected | `signboard_app` blocked by ACL (`42501`); `guard_invoice_update()` blocks commercial/status/identity changes & deletes |
| `M07-INV-06` | Negative | Active project, `app.current_user_id` = `PROJECT_MANAGER` | Attempt `INSERT INTO public.invoices` | Rejected | `42501`: `Only active OWNER or ACCOUNTS users may issue invoices` |

### Section 3.5 – Pre-Invoice Advance Reconciliation
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-PRE-01` | Positive | Active project, `ACCEPTED` quotation (total 100,000), 2 pre-invoice `ADVANCE` payments (20,000 + 15,000) with `invoice_id = NULL`, installations completed & verified | Issue final invoice for 100,000 | Invoice created with reconciled totals; pre-invoice payments keep `invoice_id = NULL` | `invoices.advance_paid = 35000.00`, `invoices.balance_amount = 65000.00`; `payments.invoice_id IS NULL` unchanged |

### Section 3.6 – Multiple Advance & Final Payments
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-PAY-01` | Positive | Active project with `ACCEPTED` quotation and issued invoice | Insert multiple `ADVANCE` and multiple `FINAL` payments using `SBL-PAY-` numbers | All succeed and update invoice balance | `invoices.advance_paid` = sum of effective `ADVANCE`; `invoices.balance_amount = total_amount - effective_paid` |
| `M07-PAY-02` | Negative | Invoice already exists for project | Insert new `ADVANCE` or `FINAL` payment with `invoice_id = NULL` | Rejected | Error `New payments after invoice issuance must reference project invoice` |
| `M07-PAY-03` | Negative | Payment row exists | `UPDATE public.payments SET amount = 1` or `DELETE FROM public.payments` | Rejected | `signboard_app` blocked by ACL; `prevent_payment_mutation_trigger` blocks all `UPDATE`/`DELETE` |

### Section 3.7 – Payment Method Validation
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-METH-01` | Positive | Active project, `ACCEPTED` quotation | Insert payments with `CASH`, `BANK_TRANSFER`, `CHEQUE`, `OTHER` (when enabled in `finance_settings`) | All 4 accepted | 4 payment rows stored with exact `payment_method` |
| `M07-METH-02` | Negative | Active project | Insert payment with `CRYPTO` or method disabled in `finance_settings` | Rejected | `payment_method_check` (`23514`) or `guard_payment_insert()` error |

### Section 3.8 – Payment Limits & Currency Consistency
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-LIM-01` | Negative | Pre-invoice `ACCEPTED` quotation total = 50,000 (`LKR`) | Insert `ADVANCE` payment of 50,001 | Rejected | Error `Payment exceeds the allowed total amount` |
| `M07-LIM-02` | Negative | Invoice total = 50,000 (`LKR`), existing effective paid = 30,000 | Insert `FINAL` payment of 20,001 | Rejected | Error `Payment exceeds the allowed total amount` |
| `M07-LIM-03` | Negative | Accepted quotation/invoice `currency_code = 'LKR'` | Insert payment with `currency_code = 'USD'` | Rejected | Error `Payment currency_code (USD) must match ... currency (LKR)` |

### Section 3.9 – Idempotency & Duplicate Submission
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-IDEM-01` | Negative | Payment inserted for `project_id = P1` with `idempotency_key = U1` | Insert second payment for `P1` with same `U1` | Rejected | `payments_project_idempotency_key_unique` violation (`23505`) |
| `M07-IDEM-02` | Positive | Payment inserted for `project_id = P1` with `idempotency_key = U1` | Insert payment for `project_id = P2` with same `U1` | Succeeds (composite uniqueness) | Both rows exist under their respective projects |
| `M07-IDEM-03` | Negative | Active project | Insert payment with `idempotency_key = NULL` | Rejected | `guard_payment_insert()` rejects `NULL` `idempotency_key` |

### Section 3.10 – Payment Reversal Lifecycle
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-REV-01` | Positive | Payment `P` exists, `app.current_user_id` = `ACCOUNTS` | `INSERT` into `payment_reversals` (`PENDING`, non-empty `reason`) | Reversal created; effective totals unchanged | `requested_at` DB-set; `finance_audit_history` has `REVERSAL_REQUESTED`; `get_project_effective_paid_total` still includes `P` |
| `M07-REV-02` | Negative | `PENDING` reversal exists, `app.current_user_id` = `ACCOUNTS` | `UPDATE payment_reversals SET reversal_status = 'APPROVED', reviewed_by = <accounts_id>` | Rejected | `42501`: `Only an active OWNER may approve or reject payment reversals` |
| `M07-REV-03` | Positive | `PENDING` reversal exists, `app.current_user_id` = `OWNER` | `UPDATE` to `REJECTED` | Reversal rejected; effective totals unchanged | `reviewed_at` DB-set; `finance_audit_history` has `REVERSAL_REJECTED`; `invoices.balance_amount` unchanged |
| `M07-REV-04` | Positive | `PENDING` reversal exists, `app.current_user_id` = `OWNER` | `UPDATE` to `APPROVED` | Reversal approved; invoice balance increases by payment amount | `finance_audit_history` has `REVERSAL_APPROVED`; `invoices.advance_paid`/`balance_amount` reconciled |
| `M07-REV-05` | Negative | `APPROVED` or `PENDING` reversal exists for `payment_id = P` | `INSERT` second `PENDING` reversal for `P`, or `UPDATE` `APPROVED` reversal, or `UPDATE` `reversal_id`/`reason` | Rejected | Unique index violation (`23505`) or immutability error (`42501`) |

### Section 3.11 – 30% Production Gate, Special Production Approval, & Manual Override
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-STG-01` | Negative | Project at Stage 5, `ACCEPTED` quotation total = 100,000, effective advance = 29,999.99, no special approval | Call `change_project_stage(P, pm_id, 6, false, 'Start prod')` with `app.current_user_id = pm_id` | Rejected | Error `effective advance payments (29999.99) are below 30% (30000.00)` |
| `M07-STG-02` | Negative | Same as `M07-STG-01`, `app.current_user_id = owner_id` | Call `change_project_stage(P, owner_id, 6, true, 'Manual override')` without special approval | Rejected | Manual override does NOT bypass 30% gate |
| `M07-STG-03` | Positive | Same as `M07-STG-01`, `app.current_user_id = owner_id` | `INSERT` into `project_production_approvals` with reason, then call `change_project_stage(P, pm_id, 6, false, 'Start prod')` (`app.current_user_id = pm_id`) | Approval recorded, audited, and Stage 6 transition succeeds | `approved_at` DB-set; `finance_audit_history` has `SPECIAL_PRODUCTION_APPROVED`; `projects.current_stage_id = 6` |
| `M07-STG-04` | Negative | Project at Stage 5, advance < 30%, `app.current_user_id` missing or `!= p_user_id` | Call `change_project_stage(...)` | Rejected | `42501`: `Trusted session actor (app.current_user_id) is required and must match p_user_id` |
| `M07-STG-05` | Negative | Project at Stage 5, advance >= 30%, `app.current_user_id = accounts_id` | Call `change_project_stage(P, accounts_id, 6, false, 'Test')` | Rejected | Existing role restriction: `ACCOUNTS is not authorized for this stage.` |

### Section 3.12 – Installation Completion, OWNER Verification, & Cancellation
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-INST-01` | Positive | `INCOMPLETE` installation, `app.current_user_id = pm_id` | `UPDATE` to `COMPLETED` | Completed with DB-generated `completed_at`; `verified_by/at` remain NULL | `completed_at IS NOT NULL`, `verified_by IS NULL` |
| `M07-INST-02` | Negative | `INCOMPLETE` or `COMPLETED` installation, `app.current_user_id = pm_id` | `UPDATE` setting `verified_by = pm_id` | Rejected | `42501`: `Only an active OWNER may verify an installation` |
| `M07-INST-03` | Positive | `COMPLETED` installation, `app.current_user_id = owner_id` | `UPDATE` setting `verified_by = owner_id` | Verified with DB-generated `verified_at` | `verified_by = owner_id`, `verified_at IS NOT NULL`; subsequent `UPDATE` rejected as immutable |
| `M07-INST-04` | Positive | `INCOMPLETE` installation, `app.current_user_id = pm_id` | `UPDATE` to `CANCELLED` with `cancelled_by = pm_id`, non-empty `cancellation_reason` | Cancelled with DB-generated `cancelled_at` | `cancelled_at IS NOT NULL`; subsequent `UPDATE` rejected as immutable |

### Section 3.13 – Project Completion Conditions
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-COMP-01` | Negative | Active project with invoice, full payment, but 1 unverified `COMPLETED` or 1 `INCOMPLETE` installation | Call `change_project_status(P, owner_id, 'COMPLETED', 'Done')` | Rejected | Error `All applicable installations must be completed and OWNER-verified` |
| `M07-COMP-02` | Negative | Active project with verified installations, invoice, but approved reversal leaves `effective_paid < total_amount` | Call `change_project_status(P, owner_id, 'COMPLETED', 'Done')` | Rejected | Error `Full payment has not been received.` |
| `M07-COMP-03` | Positive | Active project with verified installations (any cancelled ignored), invoice, `effective_paid = total_amount` | Call `change_project_status(P, owner_id, 'COMPLETED', 'Done')` | Project marked `COMPLETED` | `projects.project_status = 'COMPLETED'`, `completed_at IS NOT NULL` |

### Section 3.14 – Concurrency, Multi-Row `INSERT`, & Transaction Rollback
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-CONC-01` | Negative | Project with quotation total = 1,000, paid = 0 | Single multi-row `INSERT INTO payments ... VALUES (..., 600, ...), (..., 600, ...)` | Entire statement rolled back by `sync_invoice_payment_totals()` `AFTER INSERT` check | Error `Total effective payments (1200.00) exceed the allowed total amount (1000.00)`; 0 rows inserted |
| `M07-CONC-02` | Negative | Two concurrent sessions (`psql` / `pg` clients) on same project with remaining balance 500 | Both attempt to `INSERT` 500 payment simultaneously | Session 1 commits; Session 2 blocks on `projects FOR UPDATE` then fails limit check | Total effective paid = 500; no overpayment |

### Section 3.15 – Legacy Data Preservation
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-LEG-01` | Positive | Migration 007 applied on disposable clone of live DB | Run `database/tests/007/05_legacy_data_integrity.sql` | All legacy invariants hold | `SBL-INV-TEST-002` has `currency_code IS NULL`, `tax_enabled IS NULL`, `tax_name IS NULL`, `issued_at IS NULL`, `invoice_status IS NULL`, `tax_rate = 0.00`; legacy payments keep `payment_number IS NULL`, `idempotency_key IS NULL`, `invoice_id` unchanged |

### Section 3.16 – Application Regression Suite
| Test ID | Type | Preconditions | Test Operation | Expected Result | Database Assertions |
|---|---|---|---|---|---|
| `M07-APP-01` | Positive | Existing Node test suite | Run `node --test tests/**/*.test.js` (or per-directory) | All existing unit/controller/route/view tests pass | No regressions in existing modules |

---

## 4. Execution Commands (DO NOT RUN AGAINST LIVE DB)
1. **Verify live backup**:
   `pg_dump -U postgres -Fc -f backups/pre_007_live.dump sign_board_lanka_erp`
   `pg_restore --list backups/pre_007_live.dump > $null`
2. **Create & restore disposable test database**:
   `createdb -U postgres sign_board_lanka_erp_test_007`
   `pg_restore -U postgres -d sign_board_lanka_erp_test_007 backups/pre_007_live.dump`
3. **Run pre-migration baseline**:
   `psql -U postgres -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/tests/007/01_pre_migration_baseline.sql`
4. **Apply Migration 007 & Permissions 007**:
   `psql -U postgres -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/migrations/007_invoice_payment_management.sql`
   `psql -U postgres -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/permissions/007_invoice_payment_permissions.sql`
5. **Run post-migration read-only verification scripts**:
   `psql -U postgres -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/tests/007/02_post_migration_schema.sql`
   `psql -U postgres -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/tests/007/03_post_migration_privileges.sql`
   `psql -U postgres -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/tests/007/04_post_migration_functions_triggers.sql`
   `psql -U postgres -d sign_board_lanka_erp_test_007 -v ON_ERROR_STOP=1 -f database/tests/007/05_legacy_data_integrity.sql`
