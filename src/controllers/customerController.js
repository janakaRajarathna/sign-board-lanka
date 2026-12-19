'use strict';

const customerService = require('../services/customerService');
const customerValidator = require('../validators/customerValidator');
const { generateToken } = require('../middleware/csrfProtection');

/**
 * Extracts and validates the authenticated OWNER session user.
 *
 * @param {Object} req
 * @param {Object} res
 * @returns {Object|null}
 */
function requireOwnerSessionUser(req, res) {
  const user = req && req.session ? req.session.user : null;
  if (!user || typeof user !== 'object' || Array.isArray(user) || user.role !== 'OWNER') {
    res.status(403);
    if (typeof req?.accepts === 'function' && !req.accepts('html')) {
      res.json({ error: 'Forbidden' });
      return null;
    }
    res.type('html').send('Forbidden');
    return null;
  }
  return user;
}

/**
 * GET /customers
 * Renders the Customer Directory with search, active/inactive filter, and pagination.
 * Access: OWNER only.
 */
async function getCustomers(req, res, next) {
  try {
    const user = requireOwnerSessionUser(req, res);
    if (!user) return;

    const { search, status, page, pageSize } = customerValidator.validateListCustomersQuery(req.query);
    const csrfToken = generateToken(req);

    const data = await customerService.listCustomers({
      search,
      status,
      page,
      pageSize,
    });

    return res.render('customers/index', {
      user,
      csrfToken,
      data,
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /customers/:customerId
 * Renders the Customer Profile and full project history.
 * Access: OWNER only.
 */
async function getCustomerDetails(req, res, next) {
  try {
    const user = requireOwnerSessionUser(req, res);
    if (!user) return;

    const validation = customerValidator.validateCustomerId(req.params?.customerId);
    if (!validation.valid) {
      const err = new Error('Invalid customer ID');
      err.statusCode = 400;
      return next(err);
    }

    const csrfToken = generateToken(req);
    const details = await customerService.getCustomerDetails(validation.customerId);
    if (!details) {
      const err = new Error('Customer not found');
      err.statusCode = 404;
      return next(err);
    }

    return res.render('customers/details', {
      user,
      csrfToken,
      customer: details.customer,
      projects: details.projects,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getCustomers,
  getCustomerDetails,
};
