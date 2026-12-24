'use strict';

const userService = require('../services/userService');
const userValidator = require('../validators/userValidator');
const { generateToken } = require('../middleware/csrfProtection');

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function getOwnerUser(req, res) {
  const user = req && req.session ? req.session.user : null;
  if (!user || user.role !== 'OWNER') {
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

async function getUsersPage(req, res, next) {
  try {
    const user = getOwnerUser(req, res);
    if (!user) return;

    const users = await userService.listErpUsers({ role: user.role });
    let successMessage = null;
    if (req.query && req.query.created === '1') {
      successMessage = 'User account created and ERP access granted.';
    } else if (req.query && req.query.updated === '1') {
      successMessage = 'User access status updated.';
    }

    if (wantsJson(req)) {
      return res.status(200).json({ users });
    }

    return res.status(200).render('users/index', {
      user,
      csrfToken: generateToken(req),
      users,
      formValues: { fullName: '', email: '', roleName: 'PROJECT_MANAGER' },
      errors: {},
      formError: null,
      successMessage,
    });
  } catch (err) {
    return next(err);
  }
}

async function postCreateUser(req, res, next) {
  try {
    const user = getOwnerUser(req, res);
    if (!user) return;

    const validation = userValidator.validateCreateUserInput(req.body);
    if (!validation.valid) {
      const firstError = Object.values(validation.errors)[0] || 'Please check the highlighted fields.';
      if (wantsJson(req)) {
        return res.status(400).json({ error: firstError, errors: validation.errors });
      }
      const users = await userService.listErpUsers({ role: user.role });
      return res.status(400).render('users/index', {
        user,
        csrfToken: generateToken(req),
        users,
        formValues: validation.formValues,
        errors: validation.errors,
        formError: firstError,
        successMessage: null,
      });
    }

    try {
      const created = await userService.createErpUser({
        actorUserId: user.userId,
        role: user.role,
        ...validation.data,
      });

      if (wantsJson(req)) {
        return res.status(201).json({ user: created });
      }
      return res.redirect('/users?created=1');
    } catch (err) {
      if (err && err.name === 'UserManagementError') {
        const status = err.statusCode || 400;
        if (wantsJson(req)) {
          return res.status(status).json({ error: err.message, errors: err.fieldErrors || {} });
        }
        const users = await userService.listErpUsers({ role: user.role });
        return res.status(status).render('users/index', {
          user,
          csrfToken: generateToken(req),
          users,
          formValues: validation.formValues,
          errors: err.fieldErrors || {},
          formError: err.message,
          successMessage: null,
        });
      }
      throw err;
    }
  } catch (err) {
    return next(err);
  }
}

async function postToggleUserStatus(req, res, next) {
  try {
    const user = getOwnerUser(req, res);
    if (!user) return;

    const isActive = String(req.body && req.body.isActive) === 'true';

    try {
      const updated = await userService.setErpUserActive({
        actorUserId: user.userId,
        role: user.role,
        targetUserId: req.params.userId,
        isActive,
      });

      if (wantsJson(req)) {
        return res.status(200).json({ user: updated });
      }
      return res.redirect('/users?updated=1');
    } catch (err) {
      if (err && err.name === 'UserManagementError') {
        const status = err.statusCode || 400;
        if (wantsJson(req)) {
          return res.status(status).json({ error: err.message });
        }
        const users = await userService.listErpUsers({ role: user.role });
        return res.status(status).render('users/index', {
          user,
          csrfToken: generateToken(req),
          users,
          formValues: { fullName: '', email: '', roleName: 'PROJECT_MANAGER' },
          errors: {},
          formError: err.message,
          successMessage: null,
        });
      }
      throw err;
    }
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getUsersPage,
  postCreateUser,
  postToggleUserStatus,
};
