const express = require('express');

const healthController = require('../controllers/healthController');
const authController = require('../controllers/authController');
const dashboardController = require('../controllers/dashboardController');
const customerController = require('../controllers/customerController');
const userController = require('../controllers/userController');
const projectController = require('../controllers/projectController');
const siteVisitController = require('../controllers/siteVisitController');
const budgetController = require('../controllers/budgetController');
const designController = require('../controllers/designController');
const qualityCheckController = require('../controllers/qualityCheckController');
const installationController = require('../controllers/installationController');
const projectDocumentController = require('../controllers/projectDocumentController');
const feedbackController = require('../controllers/feedbackController');
const reportsController = require('../controllers/reportsController');
const financeSettingsController = require('../controllers/financeSettingsController');
const quotationController = require('../controllers/quotationController');
const paymentController = require('../controllers/paymentController');
const invoiceController = require('../controllers/invoiceController');
const financialReportsController = require('../controllers/financialReportsController');
const productionApprovalController = require('../controllers/productionApprovalController');
const approvalLinkController = require('../controllers/approvalLinkController');
const publicApprovalController = require('../controllers/publicApprovalController');
const projectStatusController = require('../controllers/projectStatusController');
const documentPreviewController = require('../controllers/documentPreviewController');
const requireAuth = require('../middleware/requireAuth');
const requireRole = require('../middleware/requireRole');
const requireProjectAccess = require('../middleware/requireProjectAccess');
const { routeCsrfProtection } = require('../middleware/csrfProtection');
const {
  publicApprovalSecurityHeaders,
  publicDesignFileSecurityHeaders,
  documentPreviewSecurityHeaders,
} = require('../middleware/securityHeaders');
const { handleSiteVisitPhotoUpload } = require('../middleware/siteVisitUpload');
const { handleDesignUpload } = require('../middleware/designUpload');
const { handleProjectDocumentUpload } = require('../middleware/projectDocumentUpload');
const { handleBrandingLogoUpload } = require('../middleware/brandingLogoUpload');

const router = express.Router();

router.get('/health', healthController.getHealth);
router.get('/health/db', healthController.getDatabaseHealth);

router.get('/login', authController.getLogin);
router.post('/login', authController.postLogin);

// Phase 3: Public QR Approval Portal (rate-limited BEFORE session/CSRF in src/app.js)
router.get(
  '/approve/:token',
  publicApprovalSecurityHeaders,
  publicApprovalController.getPublicApprovalPage
);

router.get(
  '/approve/:token/design-file',
  publicDesignFileSecurityHeaders,
  publicApprovalController.getPublicDesignFile
);

router.post(
  '/approve/:token/decision',
  publicApprovalSecurityHeaders,
  publicApprovalController.postPublicDecision
);

router.get(
  '/track/:token',
  publicApprovalSecurityHeaders,
  projectStatusController.getPublicProjectStatus
);

// Phase 3: Internal Approval Link & QR Administration (service enforces DESIGN=OWNER only, QUOTATION=OWNER|ACCOUNTS)
router.post(
  '/approval-links',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  approvalLinkController.postCreateApprovalLink
);

router.post(
  '/approval-links/email',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  approvalLinkController.postSendApprovalLinkEmail
);

router.post(
  '/approval-links/:linkId/revoke',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  approvalLinkController.postRevokeApprovalLink
);

router.post(
  '/approval-links/decisions/:decisionId/acknowledge',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  approvalLinkController.postAcknowledgeDecision
);

router.get(
  '/approval-links/:resourceType/:resourceId',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  approvalLinkController.getResourceApprovalLinks
);

// Phase 4: Document Previews & PDF Downloads (same template, view-model, and RBAC for preview & PDF)
router.get(
  '/documents/designs/:designId/preview',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  documentPreviewSecurityHeaders,
  documentPreviewController.getDesignPreview
);

router.get(
  '/documents/designs/:designId/pdf',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  documentPreviewSecurityHeaders,
  documentPreviewController.getDesignPdf
);

router.get(
  '/documents/quotations/:quotationId/preview',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  documentPreviewSecurityHeaders,
  documentPreviewController.getQuotationPreview
);

router.get(
  '/documents/quotations/:quotationId/pdf',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  documentPreviewSecurityHeaders,
  documentPreviewController.getQuotationPdf
);

router.get(
  '/documents/invoices/:invoiceId/preview',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  documentPreviewSecurityHeaders,
  documentPreviewController.getInvoicePreview
);

router.get(
  '/documents/invoices/:invoiceId/pdf',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  documentPreviewSecurityHeaders,
  documentPreviewController.getInvoicePdf
);

router.get('/dashboard', requireAuth, dashboardController.getDashboard);
router.post('/logout', requireAuth, authController.postLogout);

// Users & Access – OWNER-only staff registration (PROJECT_MANAGER & ACCOUNTS)
router.get(
  '/users',
  requireAuth,
  requireRole('OWNER'),
  userController.getUsersPage
);

router.post(
  '/users',
  requireAuth,
  requireRole('OWNER'),
  userController.postCreateUser
);

router.post(
  '/users/:userId/status',
  requireAuth,
  requireRole('OWNER'),
  userController.postToggleUserStatus
);

// Customers – directory & profile (OWNER only)
router.get(
  '/customers',
  requireAuth,
  requireRole('OWNER'),
  customerController.getCustomers
);

router.get(
  '/customers/:customerId',
  requireAuth,
  requireRole('OWNER'),
  customerController.getCustomerDetails
);

// Projects – listing (OWNER: all projects; PROJECT_MANAGER: assigned only via service scoping)
router.get(
  '/projects',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  projectController.getProjects
);

// Site Visits – standalone listing (OWNER: all projects; PROJECT_MANAGER: active assigned only via service scoping)
router.get(
  '/site-visits',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  siteVisitController.getSiteVisitsPage
);

// Quality Audit & Installation – OWNER & PROJECT_MANAGER (PM scoped to assigned active projects)
router.get(
  '/quality-checks',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  qualityCheckController.getQualityChecks
);

router.post(
  '/quality-checks',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  qualityCheckController.postCreateQualityCheck
);

// Installation Management – OWNER & PROJECT_MANAGER (PM scoped to assigned active projects; verify is OWNER only)
router.get(
  '/installations',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  installationController.getInstallations
);

router.post(
  '/installations',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  installationController.postCreateInstallation
);

router.post(
  '/installations/:installationId/edit',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  installationController.postUpdateInstallation
);

router.post(
  '/installations/:installationId/complete',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  installationController.postCompleteInstallation
);

router.post(
  '/installations/:installationId/cancel',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  installationController.postCancelInstallation
);

router.post(
  '/installations/:installationId/verify',
  requireAuth,
  requireRole('OWNER'),
  installationController.postVerifyInstallation
);

// Documents Management – OWNER & PROJECT_MANAGER (PM scoped to assigned projects)
router.get(
  '/documents',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  projectDocumentController.getDocuments
);

router.post(
  '/documents',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  handleProjectDocumentUpload,
  routeCsrfProtection,
  projectDocumentController.postUploadDocument
);

router.get(
  '/documents/:documentId/download',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  projectDocumentController.getDocumentDownload
);

// Customer Feedback – OWNER & PROJECT_MANAGER (strictly COMPLETED projects; enforced by DB trigger)
router.get(
  '/feedback',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  feedbackController.getFeedback
);

router.post(
  '/feedback',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  feedbackController.postCreateFeedback
);

// Operational Reports & Unified Project History – OWNER & PROJECT_MANAGER (PM scoped to assigned projects)
router.get(
  '/reports',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  reportsController.getReports
);

// Design Management – PM submits/resubmits, OWNER reviews/approves/requests revision, ACCOUNTS excluded
router.get(
  '/designs',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  designController.getDesigns
);

router.post(
  '/designs',
  requireAuth,
  requireRole('PROJECT_MANAGER'),
  handleDesignUpload,
  routeCsrfProtection,
  designController.postSubmitDesign
);

router.get(
  '/designs/:designId',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  designController.getDesignDetails
);

router.get(
  '/designs/:designId/file',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  designController.getDesignFile
);

router.post(
  '/designs/:designId/approve',
  requireAuth,
  requireRole('OWNER'),
  designController.postApproveDesign
);

router.post(
  '/designs/:designId/request-revision',
  requireAuth,
  requireRole('OWNER'),
  designController.postRequestDesignRevision
);

// Budgets – Phase 1 listing/detail & Phase 2 preparation/submission/review
router.get(
  '/budgets',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS', 'PROJECT_MANAGER'),
  budgetController.getBudgets
);

router.post(
  '/budgets',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  budgetController.postCreateBudget
);

router.get(
  '/budgets/:budgetId',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS', 'PROJECT_MANAGER'),
  budgetController.getBudgetDetails
);

router.post(
  '/budgets/:budgetId/items',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  budgetController.postAddBudgetItem
);

router.post(
  '/budgets/:budgetId/items/:itemId/edit',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  budgetController.postUpdateBudgetItem
);

router.post(
  '/budgets/:budgetId/items/:itemId/delete',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  budgetController.postDeleteBudgetItem
);

router.post(
  '/budgets/:budgetId/submit',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  budgetController.postSubmitBudget
);

router.post(
  '/budgets/:budgetId/approve',
  requireAuth,
  requireRole('OWNER'),
  budgetController.postApproveBudget
);

router.post(
  '/budgets/:budgetId/request-revision',
  requireAuth,
  requireRole('OWNER'),
  budgetController.postRequestBudgetRevision
);

// Finance Foundations – Finance Settings (OWNER: view/edit; ACCOUNTS: read-only; PM: excluded)
router.get(
  '/finance/settings',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  financeSettingsController.getFinanceSettings
);

router.post(
  '/finance/settings',
  requireAuth,
  requireRole('OWNER'),
  handleBrandingLogoUpload,
  routeCsrfProtection,
  financeSettingsController.postSaveFinanceSettings
);

// Quotations – OWNER & ACCOUNTS prepare/send/accept/revise; OWNER-only approve/request-revision; PM excluded
router.get(
  '/quotations',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS', 'PROJECT_MANAGER'),
  quotationController.getQuotations
);

router.post(
  '/quotations',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postCreateQuotation
);

router.get(
  '/quotations/:quotationId',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS', 'PROJECT_MANAGER'),
  quotationController.getQuotationDetails
);

router.post(
  '/quotations/:quotationId/header',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postUpdateQuotationHeader
);

router.post(
  '/quotations/:quotationId/import-budget-items',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postImportBudgetItems
);

router.post(
  '/quotations/:quotationId/items',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postAddQuotationItem
);

router.post(
  '/quotations/:quotationId/items/:itemId/edit',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postUpdateQuotationItem
);

router.post(
  '/quotations/:quotationId/items/:itemId/delete',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postDeleteQuotationItem
);

router.post(
  '/quotations/:quotationId/submit',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postSubmitQuotation
);

router.post(
  '/quotations/:quotationId/approve',
  requireAuth,
  requireRole('OWNER'),
  quotationController.postApproveQuotation
);

router.post(
  '/quotations/:quotationId/request-revision',
  requireAuth,
  requireRole('OWNER'),
  quotationController.postRequestQuotationRevision
);

router.post(
  '/quotations/:quotationId/send',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postSendQuotation
);

router.post(
  '/quotations/:quotationId/accept',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postAcceptQuotation
);

router.post(
  '/quotations/:quotationId/reject',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postRejectQuotationByCustomer
);

router.post(
  '/quotations/:quotationId/revise',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  quotationController.postCreateRevision
);

// Payments & Reversals – OWNER & ACCOUNTS record/request; OWNER-only approve/reject reversals; PM excluded
router.get(
  '/payments',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  paymentController.getPayments
);

router.post(
  '/payments',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  paymentController.postCreatePayment
);

router.get(
  '/payments/:paymentId',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  paymentController.getPaymentDetails
);

router.post(
  '/payments/:paymentId/reversal',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  paymentController.postRequestReversal
);

router.post(
  '/payments/:paymentId/reversal/approve',
  requireAuth,
  requireRole('OWNER'),
  paymentController.postApproveReversal
);

router.post(
  '/payments/:paymentId/reversal/reject',
  requireAuth,
  requireRole('OWNER'),
  paymentController.postRejectReversal
);

// Final Invoices – OWNER & ACCOUNTS view/issue; PM excluded
router.get(
  '/invoices',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  invoiceController.getInvoices
);

router.post(
  '/invoices',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  invoiceController.postCreateInvoice
);

router.get(
  '/invoices/:invoiceId',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  invoiceController.getInvoiceDetails
);

// Financial Reports – OWNER & ACCOUNTS view/export; PM excluded
router.get(
  '/financial-reports',
  requireAuth,
  requireRole('OWNER', 'ACCOUNTS'),
  financialReportsController.getFinancialReports
);

// Production Special Approvals – OWNER only
router.get(
  '/production-approvals',
  requireAuth,
  requireRole('OWNER'),
  productionApprovalController.getProductionApprovals
);

// New project registration form & supporting OWNER-only endpoints (registered BEFORE /projects/:projectId)
router.get(
  '/projects/new',
  requireAuth,
  requireRole('OWNER'),
  projectController.getNewProject
);

router.get(
  '/projects/customers/search',
  requireAuth,
  requireRole('OWNER'),
  projectController.searchCustomers
);

router.get(
  '/projects/managers',
  requireAuth,
  requireRole('OWNER'),
  projectController.getActiveProjectManagers
);

router.post(
  '/projects',
  requireAuth,
  requireRole('OWNER'),
  projectController.postCreateProject
);

// Project cancellation (OWNER only, registered BEFORE /projects/:projectId catch-all)
router.post(
  '/projects/:projectId/cancel',
  requireAuth,
  requireRole('OWNER'),
  requireProjectAccess(),
  projectController.postCancelProject
);

router.post(
  '/projects/:projectId/delete',
  requireAuth,
  requireRole('OWNER'),
  requireProjectAccess(),
  projectController.postDeleteProject
);

router.post(
  '/projects/:projectId/status-qr/email',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  projectController.postSendProjectStatusQrEmail
);

// Special Production Approval (OWNER only, registered BEFORE /projects/:projectId catch-all)
router.post(
  '/projects/:projectId/production-approval',
  requireAuth,
  requireRole('OWNER'),
  productionApprovalController.postCreateProductionApproval
);

// Project detail (PM assignment enforced by requireProjectAccess)
router.get(
  '/projects/:projectId',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  projectController.getProjectDetails
);

// Site Visits (OWNER: all projects; PROJECT_MANAGER: active assigned projects only)
router.get(
  '/projects/:projectId/site-visits',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  siteVisitController.listSiteVisits
);

router.post(
  '/projects/:projectId/site-visits',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  handleSiteVisitPhotoUpload,
  routeCsrfProtection,
  siteVisitController.postCreateSiteVisit
);

router.get(
  '/projects/:projectId/site-visits/:visitId',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  siteVisitController.getSiteVisitDetails
);

router.post(
  '/projects/:projectId/site-visits/:visitId/edit',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  handleSiteVisitPhotoUpload,
  routeCsrfProtection,
  siteVisitController.postEditSiteVisit
);

router.post(
  '/projects/:projectId/site-visits/:visitId/complete',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  siteVisitController.postCompleteSiteVisit
);

router.post(
  '/projects/:projectId/site-visits/:visitId/cancel',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  siteVisitController.postCancelSiteVisit
);

router.post(
  '/projects/:projectId/site-visits/:visitId/photos',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  handleSiteVisitPhotoUpload,
  routeCsrfProtection,
  siteVisitController.postUploadSiteVisitPhotos
);

router.post(
  '/projects/:projectId/site-visits/:visitId/photos/:photoId/remove',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  siteVisitController.postRemoveSiteVisitPhoto
);

router.get(
  '/projects/:projectId/site-visits/:visitId/photos/:photoId',
  requireAuth,
  requireRole('OWNER', 'PROJECT_MANAGER'),
  requireProjectAccess(),
  siteVisitController.getSiteVisitPhoto
);

module.exports = router;
