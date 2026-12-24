# Sign Board Lanka ERP — Phase 3 & Phase 4 Full Technical Audit

**Audit Date:** 2026-12-22  
**Mode:** READ-ONLY technical audit (no source, migration, test, config, or database mutations)  
**Scope:**
- **Phase 3:** Secure Public Approval Portal + QR (Customer Design Approval **and** Customer Quotation Approval)
- **Phase 4:** Design, Quotation, and Invoice Document Previews (browser preview, A4 print, PDF generation/download)

---

## 1. Executive Summary

The Sign Board Lanka ERP repository is a well-structured Node.js / Express 4 / EJS / PostgreSQL application with strong internal RBAC, server-side session authentication, CSRF protection, and rigorous PostgreSQL `SECURITY DEFINER` workflow triggers completed through **Migration 009**.

However, **neither Phase 3 nor Phase 4 currently has any implementation**:

- **Phase 3 (Public Approval Portal + QR): NOT IMPLEMENTED.** There are zero public customer-facing routes, zero cryptographically random approval tokens, zero token tables, zero QR generation/storage/revocation capabilities, and zero QR npm packages. Internal workflows strictly bind decisions to authenticated ERP actors (`OWNER` for design approval/revision; `OWNER`/`ACCOUNTS` for quotation send/customer decision recording).
- **Phase 4 (Document Previews & PDF/Print): PARTIALLY PRESENT (internal detail pages only).** Internal EJS detail views exist for designs, quotations, and invoices, and authenticated design file preview/download (`GET /designs/:designId/file`) is implemented. There are **no** A4 document templates, **no** `@media print` stylesheets, **no** PDF generation libraries, **no** company profile/branding metadata (logo, address, phone, TIN/VAT), **no** quotation discount support, and **two concrete legacy display defects** on `views/invoices/detail.ejs`.
- **Critical Pre-Existing Security Configuration Gaps:** Both `helmet` (`^8.3.0`) and `express-rate-limit` (`^8.7.5`) are installed in `package.json` **but neither is imported or mounted in `src/app.js`**. Before exposing any unauthenticated public portal routes in Phase 3, both must be wired up alongside strict token hashing, expiry, revocation, and version binding.

**Key Architectural Recommendation:** Do **not** weaken existing PostgreSQL triggers on `public.design_versions` or `public.quotations` to allow anonymous public writes. Instead, introduce isolated **public approval link** and **immutable customer decision** tables (Migration 010) so customer decisions are captured securely and surfaced inside the ERP for internal `OWNER` (design) or `OWNER`/`ACCOUNTS` (quotation) confirmation, preserving all existing internal approvals and Stage 3 → 4 → 5 → Production gates.

---

## 2. Current Architecture Overview

- **Runtime & Frameworks (`package.json:10-21`):**
  - `express`: `^4.21.2`
  - `ejs`: `^3.1.10`
  - `pg`: `^8.13.1`
  - `express-session`: `^1.19.0` + `connect-pg-simple`: `^10.0.0` (PostgreSQL schema `erp_sessions`, table `session`)
  - `argon2`: `^0.45.2`
  - `multer`: `^2.5.0` (memory storage for design & site visit uploads)
  - `dotenv`: `^16.4.5`
  - `helmet`: `^8.3.0` (**installed, unused**)
  - `express-rate-limit`: `^8.7.5` (**installed, unused**)
- **Application Entry Points:**
  - `src/server.js:1-9`: Loads `.env` and listens on `PORT || 3000`.
  - `src/app.js:1-31`: Disables `x-powered-by`, configures EJS, JSON/urlencoded body parsers (`limit: '100kb'`), serves `public/` statically, mounts `sessionMiddleware`, mounts global `csrfProtection`, mounts `src/routes/index.js`, then `notFoundHandler` and `errorHandler`.
- **Database Layer (`src/config/database.js:1-59`):**
  - Single `pg.Pool` (`max: 10`) enforcing `PGUSER === 'signboard_app'` (least-privilege application user; DDL runs as DBA).
  - Transaction actor propagation via `SELECT set_config('app.current_user_id', $1, true)` in `withActorTransaction` (`src/services/designService.js:99-117`) and `withFinanceActorTransaction` (`src/services/financeFoundationService.js:105-137`).
- **Authentication & Authorization Middleware:**
  - `src/middleware/requireAuth.js:1-59`: Validates `req.session.user` against `ALLOWED_ROLES = Set(['OWNER', 'PROJECT_MANAGER', 'ACCOUNTS'])`, sets `Cache-Control: no-store, no-cache, must-revalidate, private`.
  - `src/middleware/requireRole.js:1-86`: Route-level RBAC guard.
  - `src/middleware/requireProjectAccess.js:1-189`: `OWNER` global access; `PROJECT_MANAGER` restricted to active `public.project_assignments` (`ended_at IS NULL`).
  - `src/middleware/csrfProtection.js:1-141`: Synchronizer token pattern stored in `req.session.csrfToken` (32 random bytes, hex, constant-time `crypto.timingSafeEqual`). Rejects **all** non-`GET/HEAD/OPTIONS` requests without a session (except `MULTIPART_DEFER_PATTERN` for internal uploads).
- **Storage Layout:**
  - `storage/designs/` — UUID-named design files (`design-<uuid>.<ext>`), magic-byte validated, max 10 MB, NOT exposed via `express.static`.
  - `storage/site-visits/` — site visit photos, NOT exposed via `express.static`.
- **Error Handling (`src/middleware/errorHandler.js:1-34`):**
  - Returns generic `'Internal server error'` for 5xx when `NODE_ENV === 'production'`, otherwise returns `err.message`. Plain text/HTML string response for HTML requests (`res.type('html').send(message)`), JSON `{ error }` for API requests. No branded public error view exists.

---

## 3. Phase 3 Existing Functionality

### A. Design Approval (Internal Only)

| Capability | Status | Evidence |
|---|---|---|
| Design version management | **Implemented** | `public.design_versions` extended in `database/migrations/003_design_management.sql:238-275` with `original_filename`, `stored_filename`, `mime_type`, `file_size`, `rejected_by`, `rejected_at`, `revision_reason`. Sequential `version_number` enforced by `check_design_workflow_transition()` (`003_design_management.sql:441-449`). Partial unique indexes: `uq_design_versions_one_pending_per_project` and `uq_design_versions_one_approved_per_project`. |
| Internal OWNER approval workflow | **Implemented** | `src/routes/index.js:97-109`, `src/controllers/designController.js:281-366`, `src/services/designService.js:705-871`. Approving advances Stage 3 (`DESIGN`) → Stage 4 (`BUDGET_AND_QUOTATION`) atomically via `public.change_project_stage()`. |
| Immutable design audit history | **Implemented** | `public.design_history` (`003_design_management.sql:551-579`), populated automatically by `SECURITY DEFINER` trigger `record_design_history()` (`003_design_management.sql:722-798`). Update/Delete/Truncate blocked by triggers. |
| Authorized internal file serving | **Implemented** | `GET /designs/:designId/file` (`src/routes/index.js:90-95`, `src/controllers/designController.js:372-412`) with `resolveSafeStoragePath()` (`src/services/designService.js:36-49`), `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and `Content-Disposition`. |
| Customer-facing design review | **Missing** | Zero public routes, zero customer decision columns, zero external view. |

### B. Quotation Approval (Internal + Manual Decision Recording)

| Capability | Status | Evidence |
|---|---|---|
| Quotation creation & versioning | **Implemented** | `public.quotations` extended in `database/migrations/005_quotation_management.sql:97-190`. Sequential `version_number` per project; document numbers `SBL-QUO-*` via `allocateDocumentNumber()`. Partial unique indexes: `quotations_one_active_per_project_idx` and `quotations_one_accepted_per_project_idx`. |
| Internal OWNER approval workflow | **Implemented** | `DRAFT` → `PENDING` → `APPROVED` / `REJECTED` (OWNER revision request). Enforced in `src/services/quotationService.js:978-1133` and `check_quotation_workflow_transition()` (`database/migrations/006_customer_decision_metadata.sql:122-398`). |
| Tax-inclusive quotation totals | **Implemented** | Server-side BigInt scaled-decimal arithmetic (`src/validators/quotationValidator.js:54-114`) and `recalculateQuotationTotals()` (`src/services/quotationService.js:174-214`). DB constraint `quotation_totals_check` enforces `total_amount = subtotal + tax_amount`. Historical tax settings snapshot resolved as of `quotation_date` (`resolveHistoricalFinanceSettings()`, lines `113-172`). |
| Sent / Accepted / Rejected workflow | **Implemented (internal only)** | `POST /quotations/:quotationId/send`, `/accept`, `/reject`, `/revise` (`src/routes/index.js:268-294`). Migration 006 added `customer_decision_source` (`EMAIL`, `PHONE`, `IN_PERSON`, `OTHER`), `customer_decision_received_at`, `customer_decision_recorded_at`, `customer_decision_recorded_by`, `customer_decision_notes`. Accepting advances Stage 4 → Stage 5 (`ADVANCE_PAYMENT`). |
| Outdated version protection | **Implemented (internal)** | Only `SENT` quotations can transition to `ACCEPTED`/`REJECTED`; unique partial indexes prevent two active or two accepted quotations per project; `ACCEPTED`/`REJECTED` rows are immutable via trigger. |
| Quotation audit history | **Implemented** | `public.quotation_history` (`005_quotation_management.sql:210-252`, append-only via `prevent_quotation_history_mutation()`) + `public.finance_audit_history` via `recordFinanceAudit()`. |
| Customer self-service review | **Missing** | Zero public routes; `customer_decision_source` check constraint does not even include a portal source value. |

---

## 4. Phase 3 Missing Functionality

1. **Public Approval Link / Token Management:** No database table, service, controller, or UI to generate, list, inspect, regenerate, expire, or revoke customer approval links for a specific design version or quotation version.
2. **Unauthenticated Public Portal Routes:** No `/public/...` or `/approve/:token` routes serving a safe, minimal, login-free customer review page.
3. **Customer Design Decision Capture:** No way for a customer to submit `APPROVE`, `REJECT`, or `REQUEST_REVISION` with comments against a specific `design_id` / `version_number`.
4. **Customer Quotation Decision Capture:** No way for a customer to submit `ACCEPT`, `REJECT`, or `REQUEST_REVISION` against a specific `quotation_id` / `version_number`.
5. **Internal Notification / Confirmation Bridge:** No internal queue or banner alerting `OWNER` (designs) or `OWNER`/`ACCOUNTS` (quotations) when a customer submits a portal decision awaiting internal confirmation/action.
6. **QR Code Generation & Administration:** Completely absent (see Section 6).
7. **Public Portal Access & Abuse Logging:** No immutable log of link views, invalid token attempts, decisions submitted, or rate-limit violations (IP hash, user-agent, timestamp, event type).
8. **Customer-Safe File Delivery Endpoint:** `GET /designs/:designId/file` requires ERP login (`requireAuth` + `requireRole('OWNER', 'PROJECT_MANAGER')`). There is no token-scoped streaming endpoint for public design previews.
9. **Customer-Facing Error Views:** No clean generic HTML error page for expired, revoked, invalid, or rate-limited links (must never reveal whether a token or resource ID exists).

---

## 5. Phase 3 Security Audit

| Security Control | Status | Evidence / Finding |
|---|---|---|
| Cryptographically secure random tokens | **Missing (reusable primitive exists)** | `crypto.randomBytes(32).toString('hex')` is used for CSRF (`src/middleware/csrfProtection.js:7-9`), but no approval token generator exists. |
| Hashed token storage (no plaintext at rest) | **Missing** | No token table exists. Must store `SHA-256` hash (`token_hash BYTEA/CHAR(64) UNIQUE`), return plaintext token **once** at generation (or encrypted only if QR re-download requires it — see Section 6/19). |
| Token expiry and revocation | **Missing** | No `expires_at`, `revoked_at`, `revoked_by`, or `status` columns exist. |
| Single-purpose resource & version binding | **Missing** | Must bind each token strictly to `(resource_type IN ('DESIGN','QUOTATION'), project_id, design_id/quotation_id, version_number)` with composite FKs. |
| Replay / duplicate decision protection | **Missing** | No unique constraint or `FOR UPDATE` single-submission guard for customer portal decisions. |
| Rate limiting | **Missing** | `express-rate-limit` (`^8.7.5`) is in `package.json:16` **but never imported or used anywhere in `src/`**. |
| Security headers (CSP, HSTS, X-Frame-Options) | **Missing** | `helmet` (`^8.3.0`) is in `package.json:18` **but never imported or used anywhere in `src/`**. |
| Brute-force protection | **Missing** | No per-IP or per-token lockout/throttling on public endpoints (or on `/login`). |
| Access logging & immutable audit history | **Missing for portal** | Internal `design_history`, `quotation_history`, and `finance_audit_history` exist and are append-only, but none cover unauthenticated public views/attempts. |
| Safe public error handling (no info leak) | **Partial** | `src/middleware/errorHandler.js:19-22` hides 5xx messages in production only; 4xx errors echo `err.message` directly. Public portal routes must return uniform 404/410 messages for unknown, expired, or revoked tokens. |
| IDOR & cross-customer isolation | **Good internally / N/A publicly** | Internal routes enforce `requireAuth`, `requireRole`, and `requireProjectAccess`. Public routes must **never** accept raw `projectId`, `designId`, or `quotationId` in URLs/bodies — resolve the resource **exclusively** from the verified token hash. |
| CSRF on public POST routes | **Conflict to handle** | `src/app.js:24` mounts `csrfProtection` globally, which rejects any POST without `req.session.csrfToken` (`src/middleware/csrfProtection.js:87-113`). Public approval pages will need either an anonymous session-backed CSRF token (created on `GET /approve/:token`) or a dedicated double-submit CSRF middleware scoped to `/approve/*`. |
| Production environment hygiene | **Gap** | `.env.example:1-8` does not list `SESSION_SECRET`, even though `src/config/session.js:6-14` throws at startup if missing. `trust proxy` is not configured in `src/app.js` (needed if deployed behind Nginx/reverse proxy for accurate `express-rate-limit` client IPs and `secure` cookies). |

### Internal Approval Conflict Analysis

Both existing PostgreSQL workflow triggers intentionally enforce strict internal authority:

1. **Designs (`database/migrations/003_design_management.sql:496-538`):**
   - `check_design_workflow_transition()` requires `app.current_user_id` to match an active `OWNER` for `PENDING → APPROVED` and `PENDING → REJECTED`.
   - `APPROVED` and `REJECTED` rows are immutable (`prevent_approved_design_changes()`, lines `308-330`).
   - Approving immediately advances Stage 3 → Stage 4 (`src/services/designService.js:775-784`).
2. **Quotations (`database/migrations/006_customer_decision_metadata.sql:325-395`):**
   - `check_quotation_workflow_transition()` requires `app.current_user_id` to match an active `OWNER` or `ACCOUNTS` user.
   - `customer_decision_source` is constrained to `('EMAIL', 'PHONE', 'IN_PERSON', 'OTHER')`.
   - Accepting (`SENT → ACCEPTED`) immediately advances Stage 4 → Stage 5 (`src/services/quotationService.js:1274-1280`).

**Conclusion:** Direct public writes to `design_versions` or `quotations` would **violate** the security invariants of Migrations 003, 005, and 006 and bypass OWNER oversight. Therefore, public customer decisions MUST be written to a separate immutable `customer_approval_decisions` table, leaving internal `OWNER` (design) and `OWNER`/`ACCOUNTS` (quotation) approval gates intact.

---

## 6. QR Architecture Assessment

A full search across `package.json`, `package-lock.json`, `src/`, `views/`, and `database/migrations/` confirms **zero QR functionality exists**:

| QR Capability | Status | Notes |
|---|---|---|
| QR generation library installed | **Missing** | No `qrcode`, `qr-image`, `bwip-js`, or equivalent in `package.json` or `package-lock.json`. |
| QR-to-token / link association | **Missing** | No table or column links a QR image to an approval token. |
| QR regeneration | **Missing** | Should atomically revoke the previous token (and invalidate its QR) and issue a new token + QR. |
| QR revocation & expiry | **Missing** | Derived from the bound approval token (`revoked_at`, `expires_at`). |
| QR status / history | **Missing** | Needs audit logging in the new approval link events table + `finance_audit_history` (for quotations) / link event log. |
| Download and print | **Missing** | No PNG/SVG download endpoint or printable QR slip view. |
| OWNER/ACCOUNTS-only administration | **Missing** | Needs explicit RBAC: `OWNER` for design & quotation QR links; `ACCOUNTS` optionally for quotation QR links only (never design approval if PM/ACCOUNTS design rules apply — confirm in Section 19). |

> **Important Security Note on Hashed Tokens vs. QR Re-download:** Because only `SHA-256(token)` is stored in PostgreSQL, the ERP **cannot** reconstruct the original plaintext URL/QR after creation unless either (a) the plaintext URL/QR is shown/downloaded once at generation (highest security — regenerate if lost), or (b) the token is encrypted symmetrically with a server-side secret key stored in env (moderate risk). This is explicitly listed as Decision #1 in Section 19.

---

## 7. Phase 4 Existing Functionality

### A. Design Preview (`views/designs/detail.ejs`)
- **Data source:** `designService.getDesignDetails()` (`src/services/designService.js:352-503`) returns version metadata, all project versions, and `design_history`.
- **File storage:** Local disk `storage/designs/design-<uuid>.<ext>` (`designService.js:17, 589-592`). Magic-byte validated for PDF, PNG, JPG/JPEG, and AI (`src/validators/designValidator.js:57-115`).
- **Existing preview:** Inline `<img>` for PNG/JPEG (`views/designs/detail.ejs:188-191`), `<iframe>` for PDF (`lines 192-195`), download-only notice for AI/PostScript (`lines 196-202`).
- **Authorization:** `requireAuth` + `requireRole('OWNER', 'PROJECT_MANAGER')` + active PM project assignment check in `getDesignFileForDownload()` (`designService.js:529-542`).
- **Missing:** Branded A4 design approval sheet, customer/company header, approval signature/status block, print CSS, downloadable summary PDF.

### B. Quotation Preview (`views/quotations/detail.ejs`)
- **Data source:** `quotationService.getQuotationDetails()` (`src/services/quotationService.js:390-545`) returns header, tax snapshot, line items, history, and customer decision metadata.
- **Calculations:** Exact BigInt scaled-decimal subtotal/tax/total (`src/validators/quotationValidator.js:54-114`). **No discount field exists** anywhere in `quotations`, `quotation_items`, validators, or views.
- **Missing:** Customer address/phone/email (query only selects `c.full_name` at `quotationService.js:405`), company details (name, logo, address, phone, email, TIN/VAT), payment terms display, A4 print layout, PDF generation/download, and `ACCOUNTS`-safe/customer-safe read-only document view.

### C. Invoice Preview (`views/invoices/detail.ejs`)
- **Data source:** `financeQueryService.getInvoiceDetails()` (`src/services/financeQueryService.js:742-866`) returns invoice header, `effective_advance_paid`, `effective_total_paid`, `balance_amount`, and project payment rows with `reversal_status`.
- **Missing:** Customer address/phone/email (query only selects `c.full_name` at `financeQueryService.js:772`), company header/footer, accepted quotation line items (not fetched in `getInvoiceDetails()`!), A4 layout, print CSS, and PDF download.

---

## 8. Phase 4 Missing Functionality

1. **Shared A4 Document Rendering System:** No layout wrapper, header/footer partial, or CSS print rules (`@media print` is completely absent from `public/css/theme.css`).
2. **Company Profile / Branding Metadata:** `public.finance_settings` (`database/migrations/004_finance_foundations.sql:41-77`) stores tax, currency, date format, payment terms, and payment methods, **but has no company name, address, phone, email, website, logo, or tax registration number (TIN/VAT)**.
3. **PDF Generation & Download Endpoints:** No `/designs/:id/pdf`, `/quotations/:id/pdf`, or `/invoices/:id/pdf` routes exist; no PDF library is installed.
4. **Printable Preview Routes:** No clean chrome-free `/preview` views for Design, Quotation, or Invoice documents.
5. **Quotation Line Items on Invoice Preview:** Invoices link to `quotation_id`, but `getInvoiceDetails()` does not load `public.quotation_items`, so an invoice document cannot currently display an itemized breakdown.
6. **Multi-Page Pagination Controls:** No CSS `break-inside: avoid`, `thead { display: table-header-group; }`, or repeating page headers/footers.
7. **Discount Support (if required):** Currently not modeled in `public.quotations` or `public.quotation_items`.
8. **Document Export Audit Logging:** No audit event is recorded when a quotation/invoice/design PDF is generated or downloaded.

---

## 9. Financial Calculation and Legacy Compatibility Audit

Migration 007 (`database/migrations/007_invoice_payment_management.sql:298-365`) defines the authoritative SQL rules for effective payments:

- `public.get_project_effective_advance_total(p_project_id)`: Sums `public.payments.amount` where `payment_type = 'ADVANCE'` and **no** `public.payment_reversals` row exists with `reversal_status = 'APPROVED'`.
- `public.get_project_effective_paid_total(p_project_id)`: Sums all `public.payments.amount` where **no** `public.payment_reversals` row exists with `reversal_status = 'APPROVED'`.
- Pending (`PENDING`) and rejected (`REJECTED`) reversals are **correctly excluded** from reversal deduction and remain counted in effective paid totals.
- `public.reconcile_invoice_payment_totals(p_project_id)` updates `invoices.advance_paid = v_advance_paid` and `invoices.balance_amount = v_total_amount - v_total_paid`.

### Concrete Legacy Compatibility Defects Found

| Severity | Location | Finding |
|---|---|---|
| **High** | `views/invoices/detail.ejs:142` | Renders `<%= pay.paymentNumber %>` directly without falling back to `pay.legacyReference` (`Legacy Payment (ID X)`), even though `financeQueryService.getInvoiceDetails()` (`src/services/financeQueryService.js:821-823`) explicitly returns `paymentNumber: null` for legacy payments. Legacy rows render a blank link label. |
| **High** | `views/invoices/detail.ejs:8, 147` | `formatMoney(pay.currencyCode, pay.amount)` silently substitutes `'LKR'` when `pay.currencyCode` is `null`. This fabricates currency metadata on legacy payments, contradicting the service-layer rule in `src/services/financeQueryService.js:379`. |
| **Medium** | `views/invoices/detail.ejs:110-116` | Displays `inv.advancePaid` ("Effective Advance Paid") and `inv.balanceAmount`, but omits `inv.effectiveTotalPaid` (even though `getInvoiceDetails()` already computes and returns it at line `854`). When final payments exist, readers cannot reconcile `totalAmount - effectiveTotalPaid = balanceAmount` visually. |
| **Medium** | `src/services/financeQueryService.js:750-866` | Unlike `listEligibleProjectsForPayment()` (`lines 363-371`), `getInvoiceDetails()` does **not** verify `stored balance_amount === total_amount - effective_total_paid`. The Phase 4 invoice preview service should perform that integrity check or surface a mismatch warning. |
| **Low** | `views/quotations/detail.ejs:42-47` | `formatMoney()` casts strings via `Number(val) || 0` instead of using the existing BigInt `formatScaledDecimal` helper. Safe for values below `Number.MAX_SAFE_INTEGER`, but inconsistent with the BigInt precision policy in `quotationValidator.js` and `financeQueryService.js`. |
| **Low** | `views/invoices/detail.ejs:149-155` | Only badges `APPROVED` (`REVERSED`) and `PENDING` (`REVERSAL PENDING`). A `REJECTED` reversal silently falls through to `EFFECTIVE` (accurate mathematically, but a subtle "Reversal Rejected" note improves audit clarity). |

---

## 10. Database Impact Assessment

### Existing Reusable Tables & Functions (Migrations 001–009)
- `public.design_versions`, `public.design_history` (Migration 003)
- `public.budgets`, `public.budget_items`, `public.budget_history` (Migration 002, hardened in 008 & 009)
- `public.finance_settings`, `public.finance_setting_history`, `public.finance_document_sequences`, `public.finance_audit_history` (Migration 004)
- `public.quotations`, `public.quotation_items`, `public.quotation_history` (Migration 005 & 006)
- `public.invoices`, `public.payments`, `public.payment_reversals`, `public.project_production_approvals` + `get_project_effective_advance_total()`, `get_project_effective_paid_total()`, `reconcile_invoice_payment_totals()` (Migration 007)
- `public.customers` (has `full_name`, `email`, `phone`, `address`, `is_active` — verified in `src/services/customerService.js:90-96`)
- `public.projects`, `public.project_stages`, `public.project_assignments`, `public.users`, `public.roles`

### Required New Database Structures (Do NOT Modify Existing Workflow Triggers)

1. **`public.approval_links` (Phase 3 — New Table)**
   - Stores public portal tokens and QR link metadata bound to a single resource version.
   - Columns: `link_id` (BIGSERIAL PK), `resource_type` (`'DESIGN' | 'QUOTATION'`), `project_id` (FK `projects`), `design_id` (nullable FK composite `(project_id, design_id)` → `design_versions`), `quotation_id` (nullable FK composite `(project_id, quotation_id)` → `quotations`), `version_number` (INT NOT NULL), `token_hash` (CHAR(64) UNIQUE NOT NULL — SHA-256 hex), `status` (`'ACTIVE' | 'USED' | 'EXPIRED' | 'REVOKED'`), `expires_at` (TIMESTAMPTZ NOT NULL), `created_by` (FK `users`), `created_at` (TIMESTAMPTZ), `revoked_by` (nullable FK `users`), `revoked_at` (nullable TIMESTAMPTZ), `revoke_reason` (TEXT).
   - **CHECK constraints:** Exactly one of `design_id` or `quotation_id` populated matching `resource_type`; `expires_at > created_at`.
   - **Partial unique index:** At most one `ACTIVE` link per `(resource_type, design_id)` and per `(resource_type, quotation_id)`.
   - **Why required:** Keeps public tokens completely decoupled from `design_versions` and `quotations`; prevents outdated version approval and allows revocation/regeneration without touching immutable document rows.
   - **Legacy compatibility:** Zero impact on existing rows.

2. **`public.customer_approval_decisions` (Phase 3 — New Append-Only Table)**
   - Records decisions submitted by customers through the public portal.
   - Columns: `decision_id` (BIGSERIAL PK), `link_id` (FK `approval_links`, UNIQUE to enforce single decision per link), `resource_type` (`'DESIGN' | 'QUOTATION'`), `project_id`, `design_id`, `quotation_id`, `version_number`, `decision` (`'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED'`), `customer_comment` (TEXT), `submitted_ip_hash` (CHAR(64)), `user_agent` (VARCHAR(500)), `submitted_at` (TIMESTAMPTZ NOT NULL), `acknowledged_by` (nullable FK `users`), `acknowledged_at` (nullable TIMESTAMPTZ).
   - **Immutability trigger:** Block `DELETE` and `TRUNCATE`; allow `UPDATE` **only** once to populate `acknowledged_by`/`acknowledged_at` by an active internal user (`OWNER` for design; `OWNER`/`ACCOUNTS` for quotation) — or put acknowledgement in a separate table to keep this row strictly append-only.
   - **Why required:** Captures customer decisions securely **without** bypassing internal `OWNER` approval gates in Migrations 003/005/006.

3. **`public.approval_link_events` (Phase 3 — New Append-Only Audit Log)**
   - Records `CREATED`, `VIEWED`, `FILE_VIEWED`, `DECISION_SUBMITTED`, `REVOKED`, `EXPIRED_ACCESS`, `INVALID_ACCESS`, `RATE_LIMITED`.
   - Columns: `event_id` (BIGSERIAL PK), `link_id` (nullable FK), `event_type`, `actor_user_id` (nullable FK `users`), `ip_hash` (CHAR(64)), `user_agent` (VARCHAR(500)), `metadata` (JSONB), `created_at` (TIMESTAMPTZ).
   - **Immutability trigger:** Block `UPDATE`, `DELETE`, `TRUNCATE`.

4. **`public.finance_settings` Extension (Phase 4 — Optional/Recommended Columns)**
   - Nullable columns for company branding on A4 previews/PDFs: `company_name`, `company_address`, `company_phone`, `company_email`, `company_tax_id` (TIN/VAT), `company_logo_path`.
   - Nullable so existing singleton row (`settings_id = 1`) remains valid without backfill.
   - Mirror columns in `public.finance_setting_history` (and update `record_finance_setting_history()`).

5. **Security / Privileges Model (Following Migrations 003–009 Pattern):**
   - `signboard_app` receives least-privilege `SELECT`/`INSERT` on `approval_links` (and narrow `UPDATE` of `status`/`revoked_*` via trigger or `SECURITY DEFINER` RPC).
   - Dedicated `SECURITY DEFINER` helper owned by `signboard_function_owner` with `SET search_path = pg_catalog, public, pg_temp` to look up a link by `token_hash` and record a customer decision atomically inside a locked transaction (`FOR UPDATE`), preventing race conditions and double submissions.

---

## 11. File-by-File Reuse / Modification Map

| File | Action | Notes |
|---|---|---|
| `src/app.js` | **Extend** | Mount `helmet` (with CSP allowing inline preview images/PDFs safely), `trust proxy` config, and route-scoped `express-rate-limit`. |
| `src/routes/index.js` | **Extend** | Add public `/approve/:token` routes (outside `requireAuth`), internal `/approval-links` admin routes, and Phase 4 `/preview` + `/pdf` routes. |
| `src/middleware/csrfProtection.js` | **Reuse / Scope** | Reuse for internal routes; ensure public `GET /approve/:token` initializes anonymous session CSRF token (or add stateless CSRF check for public POSTs). |
| `src/middleware/requireAuth.js`, `requireRole.js`, `requireProjectAccess.js` | **Reuse unchanged** | Protect all QR/link admin and document preview/PDF internal endpoints. |
| `src/services/designService.js` | **Reuse** | Reuse `resolveSafeStoragePath()`, `getDesignDetails()`, `getDesignFileForDownload()`. Add read-only token-scoped wrapper for public preview. |
| `src/services/quotationService.js` | **Reuse / Extend** | Reuse `getQuotationDetails()`; extend SQL to also select `c.email`, `c.phone`, `c.address`. |
| `src/services/financeQueryService.js` | **Reuse / Extend** | Reuse `getInvoiceDetails()`; extend SQL to also select `c.email`, `c.phone`, `c.address` and `public.quotation_items` for the linked `quotation_id`, plus balance integrity check. |
| `src/services/financeFoundationService.js` | **Reuse** | Reuse `withFinanceActorTransaction()`, `recordFinanceAudit()`, `getFinanceSettings()`. |
| `src/validators/quotationValidator.js` | **Reuse** | Reuse `formatScaledDecimal()` and BigInt helpers across all Phase 4 templates to eliminate `Number()` drift. |
| `views/designs/detail.ejs` | **Extend** | Add QR/approval link management panel (for `OWNER`), customer decision status banner, and "Preview / PDF" button. |
| `views/quotations/detail.ejs` | **Extend** | Add QR/approval link management panel, customer decision banner, and "Preview / PDF" button; switch `formatMoney` to BigInt helper. |
| `views/invoices/detail.ejs` | **Fix & Extend** | Fix legacy `paymentNumber` (`legacyReference`) and `currencyCode` (no fake `'LKR'`) display bugs; show `effectiveTotalPaid`; add "Preview / PDF" button. |
| `public/css/theme.css` | **Extend** | Add `@media print` and A4 layout utility classes. |
| `.env.example` | **Extend** | Document `SESSION_SECRET`, `APP_BASE_URL` (for QR links), and optional `APPROVAL_LINK_TTL_DAYS`. |

**New Files to Create (Phase 3 & 4 Implementation — NOT created during this audit):**
- `database/migrations/010_public_approval_portal_and_qr.sql` (+ permissions file + SQL test suite)
- `database/migrations/011_company_branding_settings.sql` (optional, if DB-stored branding is chosen)
- `src/services/approvalLinkService.js`, `src/services/qrService.js`, `src/services/documentRenderService.js`
- `src/controllers/publicApprovalController.js`, `src/controllers/approvalLinkController.js`, `src/controllers/documentPreviewController.js`
- `views/public/approval-design.ejs`, `views/public/approval-quotation.ejs`, `views/public/approval-error.ejs`, `views/public/approval-submitted.ejs`
- `views/documents/design-a4.ejs`, `views/documents/quotation-a4.ejs`, `views/documents/invoice-a4.ejs`, `views/documents/partials/company-header.ejs`, `views/documents/partials/document-footer.ejs`

---

## 12. Dependency Assessment

**Installed & Reusable:**
- `crypto` (Node.js built-in): Use `randomBytes(32)`, `createHash('sha256')`, `timingSafeEqual()`.
- `helmet` (`^8.3.0`): Already installed — wire into `src/app.js`.
- `express-rate-limit` (`^8.7.5`): Already installed — wire into `/login` and `/approve/*`.
- `ejs` (`^3.1.10`): Already installed — ideal for shared A4 HTML templates.

**Missing (Require Owner Approval Before Installing):**
- **QR generation:** Recommend **`qrcode`** (pure JS, zero native deps, outputs SVG, PNG Buffer, and Data URLs cleanly).
- **PDF generation:** Two practical options:
  1. **Option A — `puppeteer-core` / `playwright` (Chromium HTML-to-PDF):** Highest fidelity; renders the **exact same** EJS A4 template as browser preview, supports complex CSS print layouts, multi-page headers/footers, and Sinhala/Unicode fonts. Trade-off: larger runtime footprint (~150–300 MB Chromium binary).
  2. **Option B — `pdfkit` (pure JS programmatic PDF):** Lightweight, fast, zero browser dependency, great for invoices/quotations, but requires maintaining a separate layout definition from EJS HTML templates.
  - *Recommendation:* Prefer **Option A** if the server environment supports Chromium (single source of truth between HTML preview & PDF); otherwise **Option B** with shared view-model builders.
- **Image processing (optional):** Not strictly required unless generating thumbnails of uploaded design PNG/JPG files; `sharp` could be added later if needed.

---

## 13. Security Risk Register

| ID | Risk | Severity | Likelihood | Mitigation |
|---|---|---|---|---|
| SEC-01 | Missing HTTP security headers (`helmet` unused) | **High** | High | Mount `helmet` in `src/app.js` with explicit CSP, `X-Frame-Options: DENY` (except same-origin PDF iframe), and `Referrer-Policy: no-referrer` on `/approve/*`. |
| SEC-02 | Missing rate limiting (`express-rate-limit` unused) | **High** | High | Add strict per-IP and per-token-hash limiters on `/approve/*` and `/login`; configure `trust proxy` properly. |
| SEC-03 | Token leakage via browser history / Referer header | **High** | Medium | Set `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and `X-Robots-Tag: noindex, nofollow` on all public portal routes; avoid external scripts/analytics on approval pages. |
| SEC-04 | Plaintext token compromise in DB or backups | **High** | Low–Med | Store only `SHA-256(token)` in `approval_links.token_hash`; compare with constant-time or indexed exact-match hash lookup. |
| SEC-05 | Public decision bypassing internal OWNER approval | **Critical** | Design | Never grant public portal direct UPDATE on `design_versions` or `quotations`. Record decisions in `customer_approval_decisions` only. |
| SEC-06 | Stale/outdated version approval via old QR/link | **High** | Medium | Bind every token to exact `(design_id | quotation_id, version_number)`; verify on GET **and** POST inside `FOR UPDATE` transaction that no newer version superseded it and status is still eligible. |
| SEC-07 | Duplicate / concurrent customer decisions | **Medium** | Medium | `UNIQUE (link_id)` on `customer_approval_decisions` + `SELECT ... FOR UPDATE` on `approval_links` row; transition link `ACTIVE → USED` atomically. |
| SEC-08 | Information disclosure via public error messages | **Medium** | Medium | Return uniform generic 404/410 message ("This approval link is invalid, expired, or no longer available.") for all invalid/expired/revoked tokens. |
| SEC-09 | IDOR via numeric IDs on public file/PDF endpoints | **High** | Design | Never accept `designId`, `quotationId`, or `projectId` on public routes. Resolve file path strictly from the verified token's bound record. |
| SEC-10 | Legacy invoice/payment currency fabrication | **Medium** | High | Fix `views/invoices/detail.ejs` so `null` currency renders `"Legacy / Unspecified"` instead of fabricating `'LKR'`. |
| SEC-11 | Missing `SESSION_SECRET` documentation in `.env.example` | **Low** | Medium | Document required env vars (`SESSION_SECRET`, `APP_BASE_URL`) before deployment. |
| SEC-12 | Global `csrfProtection` blocking or being disabled for public POSTs | **Medium** | High | Do **not** disable CSRF globally. Issue an anonymous session CSRF token on `GET /approve/:token` and validate it on `POST /approve/:token/decision`. |

---

## 14. Testing Gap Analysis

Current repository test inventory:
- **55 JavaScript test files** under `tests/` (unit, validator, middleware, controller, service, integration, view, client).
- **11 SQL database test files** under `database/tests/` (covering Migrations 007, 008, and 009).
- **0 tests** for Phase 3 (tokens, QR, public routes, customer decisions, rate limiting, `helmet`).
- **0 tests** for Phase 4 (A4 templates, PDF generation, print CSS, multi-page rendering, company branding, invoice itemized lines, legacy invoice rendering edge cases).

### Proposed Test Matrix

#### Phase 3 — Automated JS / Integration Tests
- Token generation entropy, uniqueness, and SHA-256 hashing (plaintext never persisted).
- Valid token GET renders only the bound design/quotation version and customer-safe fields (no internal budget/cost/margin data leaked!).
- Invalid, malformed, expired, and revoked tokens return uniform 404/410 generic page with `no-store`, `no-referrer`, `noindex`.
- Outdated version protection: creating a newer version or changing parent status invalidates decision submission on old token.
- Duplicate submission returns conflict/already-submitted page without modifying the first decision.
- Concurrent submission (two parallel `Promise.all` POSTs) yields exactly 1 recorded decision and 1 `409`/already-used response.
- Rate limiter triggers `429` after threshold on `/approve/:token`.
- Customer isolation: token A cannot access token B's design file or quotation data.
- Design decisions (`APPROVED` / `REJECTED` / `REVISION_REQUESTED`) and quotation decisions (`APPROVED` / `REJECTED` / `REVISION_REQUESTED`) leave `design_versions` and `quotations` statuses **unchanged** until internal `OWNER`/`ACCOUNTS` action.
- QR admin endpoints reject unauthenticated users (`401`/`302`), `PROJECT_MANAGER` (`403`), and unauthorized roles.

#### Phase 3 — Database SQL Tests (`database/tests/010/`)
- Verify `approval_links` constraints (resource_type/FK exclusivity, unique `token_hash`, partial unique active link per version, `expires_at > created_at`).
- Verify `customer_approval_decisions` `UNIQUE (link_id)` and append-only triggers (UPDATE/DELETE/TRUNCATE blocked).
- Verify `approval_link_events` immutability triggers.
- Verify `signboard_app` has least-privilege grants and `SECURITY DEFINER` helpers have fixed `search_path = pg_catalog, public, pg_temp`.

#### Phase 4 — Automated JS / Integration Tests
- Design A4 preview renders version metadata, embedded image/PDF reference, and approval status.
- Quotation A4 preview matches exact BigInt `subtotal`, `taxAmount`, `totalAmount`, currency, and customer contact details; **never** exposes linked `budgets` unit costs.
- Invoice A4 preview matches Migration 007 effective paid rules:
  - `APPROVED` reversal excluded from `effectiveAdvancePaid` / `effectiveTotalPaid` and reflected in `balanceAmount`.
  - `PENDING` and `REJECTED` reversals still counted as effective paid.
  - Legacy payment with `payment_number = NULL` renders `Legacy Payment (ID X)`.
  - Legacy invoice/payment with `currency_code = NULL` does **not** fabricate `'LKR'`.
- Authorization: `PROJECT_MANAGER` blocked (`403`) from quotation/invoice preview & PDF; unassigned PM blocked (`403`) from design preview & PDF; `ACCOUNTS` blocked (`403`) from design preview & PDF.
- Multi-page PDF smoke test (e.g., 40+ quotation line items with long descriptions) verifies non-empty valid `%PDF-` buffer and >1 page.

#### Manual Browser Tests
- Mobile & desktop layout of `/approve/:token` on Chrome/Safari.
- Scanning printed QR code with a phone camera opens the exact bound document version.
- Browser Print Preview (`Ctrl+P`) of Design, Quotation, and Invoice A4 sheets verifies margins, page breaks, repeating table headers, no clipped text, and hidden navigation chrome.
- Visual inspection of exported PDF for currency formatting, company logo, customer address, and long multi-line descriptions.

---

## 15. Recommended Implementation Architecture

```text
[OWNER / ACCOUNTS]
        │
        ▼ (POST /approval-links)
  approvalLinkService ──► SHA-256(token) ──► public.approval_links
        │
        ▼ (one-time URL / QR via qrService)
   [Customer scans QR or opens /approve/:token]
        │
        ▼ (GET /approve/:token — helmet + rateLimit + no-referrer + no-store)
  publicApprovalController
        │  (resolves resource ONLY via SHA-256(token))
        ├──► Design Preview (reuses designService safe disk streaming via token)
        └──► Quotation Preview (reuses shared A4 view-model; strips internal budget data)
        │
        ▼ (POST /approve/:token/decision — CSRF + rateLimit + FOR UPDATE lock)
  public.customer_approval_decisions (immutable) + public.approval_link_events
        │
        ▼ (visible on ERP detail page / dashboard)
[OWNER / ACCOUNTS confirms & performs existing internal ERP transition]
  (Migrations 003 / 005 / 006 / 007 triggers remain 100% intact)
```

For **Phase 4 Document Previews**:
- Build a single **view-model builder** per document type (`buildDesignDocumentViewModel`, `buildQuotationDocumentViewModel`, `buildInvoiceDocumentViewModel`) reusing existing services and Migration 007 SQL functions.
- Render **one shared A4 EJS template** per document (`views/documents/*-a4.ejs`) for:
  1. Authenticated browser preview (`/documents/<type>/:id/preview`)
  2. Print-friendly view (`window.print()` with `@media print` CSS)
  3. Server-generated PDF download (`/documents/<type>/:id/pdf`)

---

## 16. Proposed Database Migration Plan

1. **Migration 010 — `database/migrations/010_public_approval_portal_and_qr.sql`** (plus `database/permissions/010_public_approval_portal_permissions.sql`)
   - Tables: `public.approval_links`, `public.customer_approval_decisions`, `public.approval_link_events`.
   - Indexes: Unique `token_hash`, partial unique active link per version, lookup indexes on `(project_id, created_at)` and `(link_id, created_at)`.
   - Triggers: Immutability triggers on `customer_approval_decisions` and `approval_link_events`; actor validation trigger on `approval_links`.
   - Functions: `SECURITY DEFINER` helpers owned by `signboard_function_owner` with fixed `search_path`.
   - **Risk:** Low (strictly additive; zero changes to existing tables or triggers).
2. **Migration 011 — `database/migrations/011_company_branding_settings.sql`** (optional, pending Decision #4)
   - Additive nullable columns on `public.finance_settings` and `public.finance_setting_history` for company header/footer branding.
   - **Risk:** Low (nullable columns preserve singleton row `settings_id = 1`).

---

## 17. Proposed Implementation Sequence

1. **Step 0 — Security Baseline (Prerequisite):** Wire `helmet`, `express-rate-limit`, `trust proxy`, and document `SESSION_SECRET` + `APP_BASE_URL` in `.env.example`.
2. **Step 1 — Phase 4 Legacy Fixes & Shared Document Models:** Fix `views/invoices/detail.ejs` legacy rendering bugs; add customer contact fields & `quotation_items` to invoice detail query; add company branding fields if approved.
3. **Step 2 — Phase 4 A4 HTML Previews + Print CSS:** Create shared A4 EJS templates and `@media print` styles in `public/css/theme.css`.
4. **Step 3 — Phase 4 PDF Generation:** Install approved PDF dependency and add authenticated `/pdf` download routes with audit logging.
5. **Step 4 — Phase 3 Database Foundation:** Implement & verify Migration 010 + permissions + SQL tests on disposable test DB clone first (following the established Migration 007–009 discipline).
6. **Step 5 — Phase 3 Services, QR & Public Portal:** Install `qrcode`, build `approvalLinkService`, `qrService`, `publicApprovalController`, `approvalLinkController`, and customer-facing EJS views.
7. **Step 6 — Cross-Phase Integration & Tests:** Add link/QR admin panels on Design and Quotation detail pages, surface pending customer decisions to `OWNER`/`ACCOUNTS`, and run the full automated + SQL + manual browser test matrix.

---

## 18. Estimated Complexity and Dependencies

| Workstream | Complexity | Key Dependencies |
|---|---|---|
| Security baseline (`helmet`, rate limiting) | Low | Reverse-proxy `trust proxy` topology |
| Phase 4 legacy invoice fixes & view-models | Low–Medium | None |
| Phase 4 A4 HTML + Print CSS | Medium | Company branding source decision |
| Phase 4 PDF generation & download | Medium | PDF engine choice (Chromium vs `pdfkit`) |
| Phase 3 Migration 010 + SQL security tests | Medium–High | DBA migration run + `signboard_function_owner` |
| Phase 3 Public portal + QR + internal bridge | High | `qrcode` package, `APP_BASE_URL`, token storage policy |
| Combined automated & manual test matrix | Medium | Test DB clone with Migration 010 applied |

---

## 19. Open Questions and Decisions Required

1. **QR / Token Re-download Policy:** Should plaintext approval URLs be shown/downloaded **once** at creation (maximum security — regenerate if lost), or stored encrypted with an env-managed key so staff can re-download the exact same QR later?
2. **Default Link Expiry:** What default expiry window should approval links have (e.g., 7, 14, or 30 days, or aligned with `quotations.valid_until` when present)?
3. **Who Can Generate/Revoke Design Approval Links?** Confirm whether `OWNER` only, or both `OWNER` and assigned `PROJECT_MANAGER`, may create/revoke **design** QR links. (Quotation links are clearly `OWNER`/`ACCOUNTS` only.)
4. **Company Branding Storage:** Should company legal name, address, phone, email, TIN/VAT, and logo be stored in `public.finance_settings` (Migration 011, editable by `OWNER` in Finance Settings) or in static config/env?
5. **PDF Engine Choice:** Approve **Option A (`playwright`/`puppeteer-core` HTML-to-PDF)** for single-template fidelity vs **Option B (`pdfkit`)** for lightweight zero-Chromium deployment.
6. **Quotation Discounts:** Are line-item or header-level discounts required in Phase 4, or is the current subtotal + tax = total model sufficient?
7. **Customer Design Approval vs. Internal Stage Gate:** Confirm that a customer clicking "Approve" on a Design or Quotation in the public portal **records the customer decision for internal review** and does **not** automatically advance Stage 3 → 4 or Stage 4 → 5 without internal `OWNER` (design) / `OWNER` or `ACCOUNTS` (quotation) confirmation.

---

## 20. Final Recommendations

1. **Approve the isolated-table architecture** (Migration 010) to preserve the integrity of Migrations 003, 005, 006, 007, 008, and 009.
2. **Activate `helmet` and `express-rate-limit` first** — both dependencies are already installed in `package.json`.
3. **Deliver Phase 4 A4 previews and legacy invoice fixes before or alongside Phase 3**, because the Phase 3 public quotation preview should reuse the exact same customer-safe Quotation view-model (guaranteeing zero duplicate calculation logic and zero internal budget leakage).
4. **Fix the two `views/invoices/detail.ejs` legacy bugs** (`paymentNumber` null handling and fabricated `'LKR'` currency) before printing or exporting invoices.
5. **Resolve the 7 owner decisions in Section 19** before authoring any migrations or installing `qrcode` / PDF packages.
