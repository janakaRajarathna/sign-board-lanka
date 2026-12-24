'use strict';

const documentRenderService = require('../services/documentRenderService');
const pdfService = require('../services/pdfService');

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function getUser(req) {
  return req && req.session ? req.session.user : null;
}

function handleDocumentError(req, res, next, err) {
  if (err && typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
    if (wantsJson(req)) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    return res.status(err.statusCode).type('html').send(err.message);
  }
  return next(err);
}

function createDocumentHandlers({ buildViewModel, template, idParam, pdfUrlBuilder }) {
  async function preview(req, res, next) {
    try {
      const user = getUser(req);
      if (!user) return res.status(401).type('html').send('Unauthorized');

      const viewModel = await buildViewModel({
        userId: user.userId,
        role: user.role,
        [idParam]: req.params[idParam],
      });
      if (!viewModel) {
        return res.status(404).type('html').send('Document not found');
      }

      const html = await documentRenderService.renderDocumentHtml(template, {
        ...viewModel,
        isPdf: false,
        pdfUrl: pdfUrlBuilder ? pdfUrlBuilder(req.params[idParam]) : undefined,
      });
      return res.status(200).type('html').send(html);
    } catch (err) {
      return handleDocumentError(req, res, next, err);
    }
  }

  async function downloadPdf(req, res, next) {
    try {
      const user = getUser(req);
      if (!user) return res.status(401).type('html').send('Unauthorized');

      const viewModel = await buildViewModel({
        userId: user.userId,
        role: user.role,
        [idParam]: req.params[idParam],
      });
      if (!viewModel) {
        return res.status(404).type('html').send('Document not found');
      }

      const html = await documentRenderService.renderDocumentHtml(template, {
        ...viewModel,
        isPdf: true,
      });

      const pdfBuffer = await pdfService.renderHtmlToA4Pdf(html);
      const safeName = viewModel.filename || 'document.pdf';

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('Content-Length', String(pdfBuffer.length));
      return res.status(200).send(pdfBuffer);
    } catch (err) {
      return handleDocumentError(req, res, next, err);
    }
  }

  return { preview, downloadPdf };
}

const designDoc = createDocumentHandlers({
  buildViewModel: documentRenderService.buildDesignDocumentViewModel,
  template: 'documents/design-a4.ejs',
  idParam: 'designId',
  pdfUrlBuilder: (id) => `/documents/designs/${encodeURIComponent(id)}/pdf`,
});

const quotationDoc = createDocumentHandlers({
  buildViewModel: documentRenderService.buildQuotationDocumentViewModel,
  template: 'documents/quotation-a4.ejs',
  idParam: 'quotationId',
  pdfUrlBuilder: (id) => `/documents/quotations/${encodeURIComponent(id)}/pdf`,
});

const invoiceDoc = createDocumentHandlers({
  buildViewModel: documentRenderService.buildInvoiceDocumentViewModel,
  template: 'documents/invoice-a4.ejs',
  idParam: 'invoiceId',
  pdfUrlBuilder: (id) => `/documents/invoices/${encodeURIComponent(id)}/pdf`,
});

module.exports = {
  getDesignPreview: designDoc.preview,
  getDesignPdf: designDoc.downloadPdf,
  getQuotationPreview: quotationDoc.preview,
  getQuotationPdf: quotationDoc.downloadPdf,
  getInvoicePreview: invoiceDoc.preview,
  getInvoicePdf: invoiceDoc.downloadPdf,
};
