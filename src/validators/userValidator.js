'use strict';

const ALLOWED_ROLES = new Set(['PROJECT_MANAGER', 'ACCOUNTS']);

function validateCreateUserInput(body) {
  const raw = body && typeof body === 'object' ? body : {};
  const fullName = typeof raw.fullName === 'string' ? raw.fullName.trim() : '';
  const email = typeof raw.email === 'string' ? raw.email.trim().toLowerCase() : '';
  const roleName = typeof raw.roleName === 'string' ? raw.roleName.trim().toUpperCase() : '';
  const password = typeof raw.password === 'string' ? raw.password : '';
  const confirmPassword = typeof raw.confirmPassword === 'string' ? raw.confirmPassword : '';

  const errors = {};

  if (!fullName || fullName.length < 2 || fullName.length > 150) {
    errors.fullName = 'Full name must be between 2 and 150 characters.';
  }

  if (!email || email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.email = 'Please enter a valid email address.';
  }

  if (!ALLOWED_ROLES.has(roleName)) {
    errors.roleName = 'Please select Project Manager or Accounts.';
  }

  if (!password || password.length < 8 || password.length > 128) {
    errors.password = 'Password must be between 8 and 128 characters.';
  }

  if (password && confirmPassword !== password) {
    errors.confirmPassword = 'Passwords do not match.';
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    formValues: {
      fullName,
      email,
      roleName,
    },
    data: {
      fullName,
      email,
      roleName,
      password,
    },
  };
}

module.exports = {
  ALLOWED_ROLES,
  validateCreateUserInput,
};
