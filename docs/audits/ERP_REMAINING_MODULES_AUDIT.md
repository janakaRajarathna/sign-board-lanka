# Sign Board Lanka ERP — Remaining Modules Read-Only Audit

**Audit Date:** 2026-12-30  
**Scope:** Quality Check, Installation Management, Documents Management, Customer Feedback, Reports, Project History  
**Mode:** Read-only audit (no source code, schema, data, or migrations were modified during inspection).

---

## 1. Executive Summary

| Module | Status | Summary |
| :--- | :--- | :--- |
| **1. Quality Check** | **PARTIALLY IMPLEMENTED** | Real backend (`src/services/qualityCheckService.js`, `src/controllers/qualityCheckController.js`), routes (`GET/POST /quality-checks`), view (`views/quality-checks/index.ejs`), PM modal, and DB table (`public.quality_checks`) exist. **Missing:** Stage 6→7 transition on `PASS`, rework workflow for `FAIL`, per-check history/audit table, immutable trigger, and project-detail integration. |
| **2. Installation Management** | **NOT IMPLEMENTED** *(DB & guards exist)* | `public.installations` table, strict triggers (`guard_installation_write`, `check_quality_pass`, `prevent_completed_project_changes`), and completion gate (`check_project_completion`) **already exist and are live in PostgreSQL**. Zero routes, controllers, services, or views exist for CRUD/scheduling/verification/photos. |
| **3. Documents Management** | **NOT IMPLEMENTED** *(DB table & sibling uploads exist)* | `public.project_documents` table exists (0 rows, grants in place). Separate specialized file storage exists for **Site Visit photos** (`site_visit_photos`), **Design files** (`design_versions`), and **A4 PDF previews** (`/documents/{designs,quotations,invoices}/{id}/{preview,pdf}`). No general project document upload/listing/download/category UI or service exists. |
| **4. Customer Feedback** | **NOT IMPLEMENTED** *(DB table & trigger exist)* | `public.feedback` table (1 row, `rating` 1–5, `UNIQUE(project_id)`) and `check_feedback_eligibility()` trigger (requires `COMPLETED` project) exist in PostgreSQL. No routes, controllers, services, views, customer portal integration, or status/response workflow exist. |
| **5. Reports** | **PARTIALLY IMPLEMENTED** | Financial Reports (`/financial-reports`) is **fully implemented** with 5 tabs, date ranges, filters, CSV exports, and `OWNER`/`ACCOUNTS` RBAC (`financialReportsController.js`, `financialReportsService.js`, `views/financial-reports/index.ejs`). **Missing:** Project, Quality, Installation, and Feedback reports; PDF exports; `PROJECT_MANAGER` report access. |
| **6. Project History** | **PARTIALLY IMPLEMENTED** | Strong immutable per-module audit tables exist (`project_status_history`, `design_history`, `budget_history`, `quotation_history`, `site_visit_history`, `finance_audit_history`, `approval_link_events`). `views/projects/detail.ejs` renders `project_status_history`. **Missing:** Unified cross-module project timeline page/view, QC/installation/feedback/document event tracking, and standalone `/reports` + history link (currently `href="#"`). |

---

## 2. Existing Architecture Overview

- **Runtime:** Node.js + Express (`src/app.js`, `src/server.js`) + EJS server-rendered views (`views/`) + PostgreSQL (`pg` pool via `src/config/database.js`).
- **Auth & RBAC:** Session-based auth (`connect-pg-simple`), `requireAuth`, `requireRole(...)`, `requireProjectAccess(...)`, global CSRF (`src/middleware/csrfProtection.js`), rate limiters (`src/middleware/rateLimiters.js`), and strict security headers (`src/middleware/securityHeaders.js`).
- **Roles:** `OWNER`, `PROJECT_MANAGER`, `ACCOUNTS`.
- **Database pattern:** Sensitive workflows enforce invariants via PostgreSQL triggers using `current_setting('app.current_user_id', true)` and `SECURITY DEFINER` functions owned by `signboard_function_owner`.
- **File uploads:** Existing safe-path pattern (`multer` + UUID/safe filename + `resolveSafeStoragePath`) is implemented in:
  - `src/middleware/siteVisitUpload.js` + `src/services/siteVisitService.js`
  - `src/middleware/designUpload.js` + `src/services/designService.js`
  - `src/middleware/brandingLogoUpload.js`
- **Public portals:**
  - Stage tracking QR: `GET /track/:token` (`src/controllers/projectStatusController.js`, `views/public/project-status.ejs`)
  - Unified post-approval customer QR portal: `GET /approve/:token`, `GET /approve/:token/design-file`, `POST /approve/:token/decision` (`src/controllers/publicApprovalController.js`, `src/services/approvalLinkService.js`, `views/public/approval-portal.ejs`)
- **8 Canonical Project Stages (`public.project_stages`):**
  1. `PROJECT_REGISTRATION` (`id=1`)
  2. `REQUIREMENTS_GATHERING` (`id=2`)
  3. `DESIGN` (`id=3`)
  4. `BUDGET_AND_QUOTATION` (`id=4`)
  5. `ADVANCE_PAYMENT` (`id=5`)
  6. `PRODUCTION_AND_QUALITY` (`id=6`)
  7. `INSTALLATION` (`id=7`)
  8. `FINAL_PAYMENT_AND_COMPLETION` (`id=8`)

---

## 3. Existing Database Tables, Relevant Columns, Constraints & Grants

### 3.1 `public.quality_checks` (1 row)
- **Columns:** `quality_check_id` (bigint PK), `project_id` (bigint FK -> `projects`), `checked_by` (bigint FK -> `users`), `check_date` (timestamptz, default `CURRENT_TIMESTAMP`), `result` (varchar, `CHECK IN ('PASS','FAIL')`), `remarks` (text nullable), `created_at` (timestamptz).
- **Triggers:** None.
- **`signboard_app` grants:** `SELECT, INSERT, UPDATE`.

### 3.2 `public.installations` (1 row)
- **Columns:** `installation_id` (bigint PK), `project_id` (bigint FK -> `projects`), `installation_date` (timestamptz), `team_details` (text nullable), `installation_status` (varchar, default `'INCOMPLETE'`, `CHECK IN ('INCOMPLETE','COMPLETED','CANCELLED')`), `completed_at` (timestamptz nullable), `notes` (text nullable), `recorded_by` (bigint FK -> `users`), `created_at` (timestamptz), `verified_by` (bigint nullable FK -> `users`), `verified_at` (timestamptz nullable), `cancelled_by` (bigint nullable FK -> `users`), `cancelled_at` (timestamptz nullable), `cancellation_reason` (text nullable), `updated_at` (timestamptz nullable), `updated_by` (bigint nullable FK -> `users`).
- **Constraints:** `installation_completion_check`, `installation_status_check`.
- **Triggers:**
  - `guard_installation_write_trigger` -> `guard_installation_write()` (`SECURITY DEFINER`, fixed `search_path`)
  - `installation_quality_check_trigger` -> `check_quality_pass()`
  - `prevent_completed_installations_trigger` -> `prevent_completed_project_changes()`
- **`signboard_app` grants:** `SELECT, INSERT, UPDATE`.

### 3.3 `public.project_documents` (0 rows)
- **Columns:** `document_id` (bigint PK), `project_id` (bigint FK -> `projects`), `payment_id` (bigint nullable FK -> `payments` + composite FK `(project_id, payment_id)`), `document_name` (varchar), `category` (varchar, `CHECK IN ('REQUIREMENTS','DESIGN','QUOTATION','PAYMENT_EVIDENCE','INSTALLATION_PHOTO','OTHER')`), `file_path` (text), `file_type` (varchar nullable), `file_size` (bigint nullable, `CHECK >= 0`), `description` (text nullable), `uploaded_by` (bigint FK -> `users`), `uploaded_at` (timestamptz).
- **Triggers:** None.
- **`signboard_app` grants:** `SELECT, INSERT, UPDATE`.

### 3.4 `public.feedback` (1 row)
- **Columns:** `feedback_id` (bigint PK), `project_id` (bigint FK -> `projects`, `UNIQUE`), `rating` (integer, `CHECK 1..5`), `comments` (text nullable), `feedback_date` (timestamptz), `recorded_by` (bigint FK -> `users`).
- **Triggers:** `feedback_eligibility_trigger` -> `check_feedback_eligibility()`.
- **`signboard_app` grants:** `SELECT, INSERT, UPDATE`.

### 3.5 History / Audit Tables
| Table | Rows | `signboard_app` Grants | Notes |
| :--- | ---: | :--- | :--- |
| `public.project_status_history` | 42 | `SELECT` | Tracks `STAGE_CHANGE`, `MANUAL_STAGE_CHANGE`, `PROJECT_CANCELLED`, `PROJECT_REACTIVATED`, `PROJECT_COMPLETED`. Immutable via triggers. |
| `public.design_history` | 16 | `SELECT` | Immutable via triggers. |
| `public.budget_history` | 21 | `INSERT, SELECT` | Budget event history. |
| `public.quotation_history` | 27 | `INSERT, SELECT` | Immutable via triggers. |
| `public.site_visit_history` | 114 | `INSERT, SELECT` | Immutable via triggers; includes photo events. |
| `public.finance_audit_history` | 29 | `INSERT, SELECT` | Stores `old_values` / `new_values` JSONB. Immutable via triggers. |
| `public.approval_link_events` | 8 | `SELECT` | Public approval portal audit events. |

### 3.6 Related Existing Media Tables
- `public.site_visit_photos` (15 rows) — grants: `INSERT, SELECT, UPDATE`.
- `public.design_versions` (9 rows) — grants: `INSERT, SELECT, UPDATE`.

---

## 4. Module-by-Module Audit Findings

### 4.1 Quality Check — `PARTIALLY IMPLEMENTED`

**Verified Implemented**
- Routes (`src/routes/index.js`): `GET /quality-checks`, `POST /quality-checks` (`OWNER`, `PROJECT_MANAGER`).
- Controller: `src/controllers/qualityCheckController.js` (`getQualityChecks`, `postCreateQualityCheck`).
- Service: `src/services/qualityCheckService.js` (`recordQualityCheck`, `listEligibleProjectsForQc`, `listQualityChecks`).
  - Enforces `ACTIVE` project status, `PROJECT_MANAGER` assignment via `project_assignments.ended_at IS NULL`, `PASS`/`FAIL` validation, combined checklist + remarks <= 2000 chars.
- Views:
  - `views/quality-checks/index.ejs` (record form, checklist checkboxes, search/result filters, paginated inspection log).
  - `views/dashboards/pm.ejs` (real `POST /quality-checks` modal, sidebar link `/quality-checks`, link card to `/quality-checks`).
  - `views/dashboards/owner.ejs` (sidebar link `/quality-checks` + `IMPLEMENTED_PATHS`).
  - `views/partials/project-shell-start.ejs` (sidebar link `/quality-checks`).
- Dashboard integration: `src/services/dashboardDataService.js` computes `pendingQualityChecksCount` (Stage 6 without `PASS`), `QUALITY_CHECK` action items, and `recentQualityChecks` (latest 10).
- Tests: `tests/services/qualityCheckService.test.js`, `tests/views/pmDashboardView.test.js`.

**Missing / Partially Implemented**
- **No stage transition on `PASS`:** Recording `PASS` does not advance Stage 6 (`PRODUCTION_AND_QUALITY`) to Stage 7 (`INSTALLATION`) or insert into `project_status_history`.
- **No rework workflow on `FAIL`:** A `FAIL` check only logs a row; no rework status, assignee, due date, or re-inspection link.
- **No immutability / audit trigger:** `public.quality_checks` has 0 triggers and `signboard_app` retains `UPDATE` grant.
- **Unstructured checklist:** Checked items are concatenated as plain text into `remarks`.
- **Stage eligibility gap:** `listEligibleProjectsForQc()` allows recording QC on any `ACTIVE` project regardless of current stage.
- **Test coverage gap:** No route/integration test for `GET/POST /quality-checks` and no DB-backed test verifying PM assignment isolation.
- **Label mismatch:** Menu/title says "Quality Audit & Installation" / "Quality & Installation", while the page only implements Quality Checks.

---

### 4.2 Installation Management — `NOT IMPLEMENTED` *(Database Layer Ready)*

**Verified Implemented (DB & Read-Only Queries Only)**
- Table `public.installations` and full lifecycle triggers (`guard_installation_write`, `check_quality_pass`, `prevent_completed_project_changes`) are live.
- `check_project_completion()` requires:
  - `total_amount` from `public.invoices`
  - >= 1 `COMPLETED` installation
  - 0 `INCOMPLETE` installations
  - 0 unverified `COMPLETED` installations (`verified_by IS NULL OR verified_at IS NULL`)
  - Exact full effective payment (`v_paid_amount = v_total_amount`).
- `src/services/invoiceService.js` and `src/services/financeQueryService.js` already read `public.installations`.
- `src/services/dashboardDataService.js` computes `upcomingInstallationsCount` and emits `INSTALLATION` action items.

**Missing**
- No `installationService.js`, `installationController.js`, routes, or views.
- `Coordinate Installation` button in `views/dashboards/pm.ejs` still calls `triggerDemoAction(...)`.
- No dedicated `installation_photos` table (`project_documents.category` supports `'INSTALLATION_PHOTO'`).

**Security / Consistency Notes**
- Any future `installationService` must set `app.current_user_id` inside a transaction (`SELECT set_config('app.current_user_id', $1, true)`).
- `check_quality_pass()` lacks `SECURITY DEFINER` and fixed `search_path`.
- `guard_installation_write()` checks role (`OWNER`/`PROJECT_MANAGER`) but not `project_assignments`; the service layer must enforce PM assignment scoping.

---

### 4.3 Documents Management — `NOT IMPLEMENTED` *(DB Table & Specialized Uploads Exist)*

**Verified Implemented**
- `public.project_documents` table exists (0 rows, grants `INSERT, SELECT, UPDATE`).
- Existing specialized file storage (not using `project_documents`):
  1. Site Visit photos: `site_visit_photos` via `src/middleware/siteVisitUpload.js` and `src/services/siteVisitService.js`.
  2. Design versions: `design_versions` via `src/middleware/designUpload.js` and `src/services/designService.js`.
  3. Generated A4 document previews & PDFs: `src/controllers/documentPreviewController.js` (`/documents/designs/:designId/{preview,pdf}`, `/documents/quotations/:quotationId/{preview,pdf}`, `/documents/invoices/:invoiceId/{preview,pdf}`).

**Missing**
- No routes, controller, service, validator, multer middleware, or views for `public.project_documents`.
- Sidebar `Documents & Feedback` is `href="#"` in `views/dashboards/owner.ejs` and `views/dashboards/pm.ejs`.
- No `is_customer_visible` column on `project_documents`.
- No version column on `project_documents`.
- No triggers enforcing actor validation, immutability, or `ACTIVE` project status on `project_documents`.
- No payment evidence upload UI wired to `project_documents.payment_id`.

---

### 4.4 Customer Feedback — `NOT IMPLEMENTED` *(DB Table & Trigger Exist)*

**Verified Implemented**
- `public.feedback` table exists (1 row, `UNIQUE(project_id)`, `rating` 1..5, `comments`, `feedback_date`, `recorded_by`).
- `feedback_eligibility_trigger -> check_feedback_eligibility()` enforces `projects.project_status = 'COMPLETED'`.

**Missing**
- No routes, controller, service, or views for feedback submission or listing.
- No customer-facing feedback portal (neither `/track/:token` nor `/approve/:token`).
- No status tracking, internal response field, or attachments.
- Sidebar `Documents & Feedback` is `href="#"` in `owner.ejs` and `pm.ejs`.
- **Workflow note:** Feedback is strictly post-completion and post-final-payment; it does not gate payment or completion.

---

### 4.5 Reports — `PARTIALLY IMPLEMENTED`

**Verified Implemented**
- **Financial Reports** (`OWNER` & `ACCOUNTS` only):
  - Route: `GET /financial-reports` (`src/routes/index.js`).
  - Controller: `src/controllers/financialReportsController.js` (489 lines).
  - Service: `src/services/financialReportsService.js` (1,569 lines).
  - View: `views/financial-reports/index.ejs`.
  - Features: 5 tabs (`tab1`–`tab5`), timeframe presets (`today`, `week`, `month`, `prev_month`, `year`, `all`, `custom`), search, pagination, CSV exports (`summary`, `payments`, `outstanding`, `invoices`, `project`, `reversals`), multi-currency grouping, exact decimal math.
  - Tests: `tests/controllers/financialReportsController.test.js`, `tests/services/financialReportsService.test.js`.
- Operational dashboards for `OWNER`, `PROJECT_MANAGER`, and `ACCOUNTS` via `src/services/dashboardDataService.js`.

**Missing**
- No Project Status/Pipeline, Quality Check, Installation, or Customer Feedback reports.
- No PDF export for reports (`src/services/pdfService.js` handles A4 documents only).
- No `PROJECT_MANAGER` report access (`Reports & History` is `href="#"` in `owner.ejs` and `pm.ejs`).

---

### 4.6 Project History — `PARTIALLY IMPLEMENTED`

**Verified Implemented**
- Immutable per-module DB audit tables (all populated; see Section 3.5).
- `views/projects/detail.ejs` renders `project_status_history` via `src/services/projectService.js`.
- Module detail pages show their own local history (`designs/detail.ejs`, `budgets/detail.ejs`, `quotations/detail.ejs`, site visit history in `projects/detail.ejs`).

**Missing**
- No unified cross-module project timeline aggregating status, site visits, designs, budgets, quotations, QC, installations, invoices, payments, documents, and feedback.
- No standalone `Reports & History` page (`href="#"` in `owner.ejs` and `pm.ejs`).
- No dedicated audit tables for `quality_checks`, `installations`, `project_documents`, or `feedback`.

---

## 5. Sidebar Navigation Matrix (Current State)

| Sidebar Item | Owner (`owner.ejs`) | PM (`pm.ejs`) | Accounts (`accounts.ejs`) |
| :--- | :--- | :--- | :--- |
| Quality & Installation | `/quality-checks` *(QC only)* | `/quality-checks` *(QC only)* | — |
| Documents & Feedback | `#` *(unwired)* | `#` *(unwired)* | — |
| Reports & History | `#` *(unwired)* | `#` *(unwired)* | — |
| Financial Reports | `/financial-reports` | — | `/financial-reports` |

---

## 6. Key Bugs, Security Risks & Workflow Inconsistencies

1. **Unwired sidebar links (`href="#"`):** `documents-and-feedback` and `reports-and-history` in `views/dashboards/owner.ejs` and `views/dashboards/pm.ejs`.
2. **PM dashboard demo button:** `Coordinate Installation` in `views/dashboards/pm.ejs` still calls `triggerDemoAction(...)`.
3. **Quality Check stage/rework gap:** `qualityCheckService.recordQualityCheck()` accepts any `ACTIVE` stage and does not advance Stage 6 → Stage 7 on `PASS` or track rework on `FAIL`.
4. **Missing DB triggers:** `quality_checks` (no immutability trigger, `UPDATE` granted), `project_documents` (no actor/status/immutability triggers), `feedback` (`check_feedback_eligibility()` lacks fixed `search_path`).
5. **Hardening consistency:** `check_quality_pass()`, `check_feedback_eligibility()`, and `prevent_completed_project_changes()` do not set `SET search_path = pg_catalog, public, pg_temp`.
6. **File storage separation:** Design files and Site Visit photos are stored outside `project_documents`; a unified Documents hub should reference them rather than duplicating files on disk.
7. **Uncommitted change observed:** `views/login.ejs` has an uncommitted modification (`M views/login.ejs`) and was preserved untouched.

---

## 7. Dependencies Between Modules

```text
Quality Check (PASS in public.quality_checks)
    └── required by trigger check_quality_pass() BEFORE INSERT on public.installations

Installations (public.installations)
    ├── all applicable must be COMPLETED + OWNER-verified (verified_by IS NOT NULL)
    ├── required by src/services/invoiceService.js (final invoice eligibility)
    └── required by trigger check_project_completion() BEFORE project_status = 'COMPLETED'

Invoices + Payments (public.invoices, public.payments)
    └── exact full effective payment required by check_project_completion()

Customer Feedback (public.feedback)
    └── required by trigger check_feedback_eligibility(): project_status = 'COMPLETED'

Project Documents (public.project_documents)
    └── optional composite FK (project_id, payment_id) -> payments(project_id, payment_id)
```

---

## 8. Existing Automated Tests (Relevant to Scope)

- `tests/services/qualityCheckService.test.js` — 3 unit tests (auth, validation, remarks length). No DB/route integration tests yet.
- `tests/views/pmDashboardView.test.js` — PM dashboard rendering including Quality Audit & Installation link card.
- `tests/views/ownerDashboardView.test.js` — Owner dashboard rendering.
- `tests/controllers/financialReportsController.test.js` & `tests/services/financialReportsService.test.js` — Financial Reports coverage.
- `tests/services/projectService.test.js` & `tests/views/projectsViews.test.js` — Project detail & status history coverage.
- **No tests exist** for Installation Management, Documents Management (`project_documents`), Customer Feedback, or non-financial Reports.

---

## 9. Minimal Implementation Recommendations & Suggested Order

1. **Installation Management** *(Highest priority — unblocks final invoice & project completion)*
   - Reuse existing `public.installations` table and `guard_installation_write()` trigger (no schema change required).
   - Add `installationService.js`, `installationController.js`, routes (`GET/POST /installations`, `POST /installations/:id/complete`, `/verify`, `/cancel`), and UI (tab/section on `/quality-checks` or dedicated `/installations`).
   - Run mutations inside a transaction with `set_config('app.current_user_id', ...)` and enforce PM assignment scoping in the service.
   - Replace `triggerDemoAction` on PM dashboard `Coordinate Installation`.

2. **Quality Check Hardening**
   - Restrict/warn when recording QC outside Stage 6 (`PRODUCTION_AND_QUALITY`).
   - Add optional rework note / re-inspection link on `FAIL`.
   - Minimal migration: make `quality_checks` append-only (revoke `UPDATE` or add immutability trigger) and add fixed `search_path` to `check_quality_pass()`, `check_feedback_eligibility()`, and `prevent_completed_project_changes()`.

3. **Documents Management**
   - Reuse `public.project_documents` + safe upload pattern from `src/middleware/siteVisitUpload.js` and `resolveSafeStoragePath()`.
   - Add `projectDocumentService.js`, `projectDocumentController.js`, routes under `/projects/:projectId/documents` and a unified documents view.
   - Optionally add `is_customer_visible` boolean via minimal migration if customer portal sharing is required.

4. **Customer Feedback**
   - Reuse `public.feedback` (`UNIQUE(project_id)`, `rating` 1–5, `comments`).
   - Add `feedbackService.js`, `feedbackController.js`, and UI (combined under `/documents-feedback` or dedicated `/feedback`) strictly for `COMPLETED` projects.

5. **Operational Reports & Unified Project History**
   - Reuse `financialReportsService.js` patterns (CSV export, date range presets, pagination).
   - Add `/reports` with tabs for Projects, Quality Checks, Installations, and Feedback (role-scoped: `OWNER` all, `PROJECT_MANAGER` assigned).
   - Add a read-only Unified Project Timeline joining existing `*_history` tables (`project_status_history`, `site_visit_history`, `design_history`, `budget_history`, `quotation_history`, `finance_audit_history`).
