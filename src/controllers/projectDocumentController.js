'use strict';

const fs = require('fs');
const projectDocumentService = require('../services/projectDocumentService');
const { ProjectDocumentError, parsePositiveInteger, VALID_CATEGORIES } = projectDocumentService;
const { generateToken } = require('../middleware/csrfProtection');

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);
const CATEGORY_LIST = Array.from(VALID_CATEGORIES);

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function getAuthorizedUser(req, res) {
  const user = req && req.session ? req.session.user : null;
  if (!user || typeof user !== 'object' || Array.isArray(user)) {
    res.status(401);
    if (wantsJson(req)) {
      res.json({ error: 'Unauthorized' });
    } else {
      res.redirect('/login');
    }
    return null;
  }
  if (!ALLOWED_ROLES.has(user.role)) {
    res.status(403);
    if (wantsJson(req)) {
      res.json({ error: 'Forbidden' });
    } else {
      res.type('html').send('Forbidden');
    }
    return null;
  }
  return user;
}

function setFlash(req, message) {
  if (req && req.session) {
    req.session.documentFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.documentFlash) {
    const msg = req.session.documentFlash;
    delete req.session.documentFlash;
    return msg;
  }
  return null;
}

async function renderIndexWithError(req, res, next, { user, statusCode, docError, fieldErrors, formValues }) {
  try {
    const [data, eligibleProjects] = await Promise.all([
      projectDocumentService.listProjectDocuments({
        userId: user.userId,
        role: user.role,
        page: 1,
        pageSize: 15,
      }),
      projectDocumentService.listEligibleProjectsForDocuments({
        userId: user.userId,
        role: user.role,
      }),
    ]);

    return res.status(statusCode).render('documents-hub/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleProjects,
      categories: CATEGORY_LIST,
      docError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (err) {
    return next(err);
  }
}

async function getDocuments(req, res, next) {
  try {
    const user = getAuthorizedUser(req, res);
    if (!user) return;

    const { search, category, projectId, page } = req.query || {};

    const [data, eligibleProjects] = await Promise.all([
      projectDocumentService.listProjectDocuments({
        userId: user.userId,
        role: user.role,
        search: typeof search === 'string' ? search : '',
        category: typeof category === 'string' ? category : '',
        projectId: projectId || null,
        page: parsePositiveInteger(page) || 1,
        pageSize: 15,
      }),
      projectDocumentService.listEligibleProjectsForDocuments({
        userId: user.userId,
        role: user.role,
      }),
    ]);

    if (wantsJson(req)) {
      return res.json({ ...data, eligibleProjects, categories: CATEGORY_LIST });
    }

    return res.render('documents-hub/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleProjects,
      categories: CATEGORY_LIST,
      docError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    return next(err);
  }
}

async function postUploadDocument(req, res, next) {
  const user = getAuthorizedUser(req, res);
  if (!user) return;

  const body = req.body || {};

  if (req.uploadError) {
    return renderIndexWithError(req, res, next, {
      user,
      statusCode: 400,
      docError: req.uploadError,
      fieldErrors: { documentFile: req.uploadError },
      formValues: body,
    });
  }

  try {
    const created = await projectDocumentService.uploadProjectDocument({
      userId: user.userId,
      role: user.role,
      projectId: body.projectId,
      documentName: body.documentName,
      category: body.category,
      description: body.description,
      file: req.file,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ document: created });
    }

    setFlash(req, `Document "${created.documentName}" uploaded for ${created.projectCode}.`);
    return res.redirect('/documents');
  } catch (err) {
    if (err instanceof ProjectDocumentError || (err && err.name === 'ProjectDocumentError')) {
      const status = err.statusCode || 400;
      if (wantsJson(req)) {
        return res.status(status).json({ error: err.message, fieldErrors: err.fieldErrors || {} });
      }
      return renderIndexWithError(req, res, next, {
        user,
        statusCode: status,
        docError: err.message,
        fieldErrors: err.fieldErrors,
        formValues: body,
      });
    }
    return next(err);
  }
}

async function getDocumentDownload(req, res, next) {
  try {
    const user = getAuthorizedUser(req, res);
    if (!user) return;

    const meta = await projectDocumentService.getProjectDocumentFile({
      userId: user.userId,
      role: user.role,
      documentId: req.params.documentId,
    });

    if (!fs.existsSync(meta.diskPath)) {
      const err = new Error('Document file not found on storage.');
      err.statusCode = 404;
      return next(err);
    }

    const safeName = String(meta.documentName || 'document')
      .replace(/[\r\n"]/g, '_')
      .slice(0, 180);

    res.setHeader('Content-Type', meta.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `${req.query?.download === '1' ? 'attachment' : 'inline'}; filename="${safeName}"`
    );

    const stream = fs.createReadStream(meta.diskPath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).send('Failed to read file.');
    });
    return stream.pipe(res);
  } catch (err) {
    if (err instanceof ProjectDocumentError || (err && err.name === 'ProjectDocumentError')) {
      return res.status(err.statusCode || 400).send(err.message);
    }
    return next(err);
  }
}

module.exports = {
  getDocuments,
  postUploadDocument,
  getDocumentDownload,
};
