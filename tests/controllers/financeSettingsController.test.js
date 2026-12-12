'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
const servicePath = path.resolve(__dirname, '../../src/services/financeFoundationService.js');
const originalDbCache = require.cache[databaseConfigPath];
const originalServiceCache = require.cache[servicePath];

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async () => ({ rows: [] }),
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  },
};

const realService = require('../../src/services/financeFoundationService');

let mockGetSettings = async () => ({ ...realService.DEFAULT_FINANCE_SETTINGS });
let mockListHistory = async () => ({
  items: [],
  pagination: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 },
});
let mockUpsertSettings = async () => ({ ...realService.DEFAULT_FINANCE_SETTINGS, isConfigured: true });

require.cache[servicePath] = {
  id: servicePath,
  filename: servicePath,
  loaded: true,
  exports: {
    ...realService,
    getFinanceSettings: (...args) => mockGetSettings(...args),
    listFinanceSettingHistory: (...args) => mockListHistory(...args),
    upsertFinanceSettings: (...args) => mockUpsertSettings(...args),
  },
};

const controller = require('../../src/controllers/financeSettingsController');

function createMockRes() {
  return {
    statusCode: 200,
    redirectUrl: null,
    rendered: null,
    jsonPayload: null,
    textPayload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    redirect(url) {
      this.redirectUrl = url;
      return this;
    },
    render(view, locals) {
      this.rendered = { view, locals };
      return this;
    },
    json(payload) {
      this.jsonPayload = payload;
      return this;
    },
    type() {
      return this;
    },
    send(payload) {
      this.textPayload = payload;
      return this;
    },
  };
}

describe('financeSettingsController', () => {
  after(() => {
    if (originalDbCache) {
      require.cache[databaseConfigPath] = originalDbCache;
    } else {
      delete require.cache[databaseConfigPath];
    }
    if (originalServiceCache) {
      require.cache[servicePath] = originalServiceCache;
    } else {
      delete require.cache[servicePath];
    }
  });

  beforeEach(() => {
    mockGetSettings = async () => ({ ...realService.DEFAULT_FINANCE_SETTINGS });
    mockListHistory = async () => ({
      items: [],
      pagination: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 },
    });
    mockUpsertSettings = async () => ({ ...realService.DEFAULT_FINANCE_SETTINGS, isConfigured: true });
  });

  it('renders read-only view for ACCOUNTS on GET /finance/settings', async () => {
    const req = {
      session: { user: { userId: 3, fullName: 'Accounts', role: 'ACCOUNTS' }, csrfToken: 'a'.repeat(64) },
      query: {},
      accepts: (type) => (type === 'html' ? 'html' : false),
    };
    const res = createMockRes();
    await controller.getFinanceSettings(req, res, (err) => {
      throw err;
    });

    assert.strictEqual(res.rendered.view, 'finance/settings');
    assert.strictEqual(res.rendered.locals.isReadOnly, true);
  });

  it('returns JSON payload on GET /finance/settings when client prefers JSON', async () => {
    const req = {
      session: { user: { userId: 1, fullName: 'Owner', role: 'OWNER' } },
      query: {},
      accepts: () => false,
    };
    const res = createMockRes();
    await controller.getFinanceSettings(req, res, (err) => {
      throw err;
    });

    assert.ok(res.jsonPayload.settings);
    assert.ok(res.jsonPayload.history);
  });

  it('rejects ACCOUNTS on POST /finance/settings with 403', async () => {
    const req = {
      session: { user: { userId: 3, fullName: 'Accounts', role: 'ACCOUNTS' } },
      body: {},
      accepts: () => false,
    };
    const res = createMockRes();
    await controller.postSaveFinanceSettings(req, res, (err) => {
      throw err;
    });

    assert.strictEqual(res.statusCode, 403);
    assert.deepStrictEqual(res.jsonPayload, { error: 'Forbidden' });
  });

  it('redirects with flash message after valid OWNER POST /finance/settings', async () => {
    const req = {
      session: { user: { userId: 1, fullName: 'Owner', role: 'OWNER' }, csrfToken: 'a'.repeat(64) },
      body: { currencyCode: 'LKR', dateFormat: 'DD/MM/YYYY', paymentMethods: ['CASH'] },
      accepts: (type) => (type === 'html' ? 'html' : false),
    };
    const res = createMockRes();
    await controller.postSaveFinanceSettings(req, res, (err) => {
      throw err;
    });

    assert.strictEqual(res.redirectUrl, '/finance/settings');
    assert.strictEqual(req.session.financeSettingsFlash, 'Finance settings saved successfully.');
  });

  it('re-renders form with 400 and fieldErrors on validation FinanceError', async () => {
    mockUpsertSettings = async () => {
      throw new realService.FinanceError('Invalid fields', {
        statusCode: 400,
        fieldErrors: { taxRate: 'Tax rate is required when tax is enabled.' },
      });
    };

    const req = {
      session: { user: { userId: 1, fullName: 'Owner', role: 'OWNER' }, csrfToken: 'a'.repeat(64) },
      body: { taxEnabled: 'true', currencyCode: 'LKR', dateFormat: 'DD/MM/YYYY', paymentMethods: ['CASH'] },
      accepts: (type) => (type === 'html' ? 'html' : false),
    };
    const res = createMockRes();
    await controller.postSaveFinanceSettings(req, res, (err) => {
      throw err;
    });

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.rendered.view, 'finance/settings');
    assert.strictEqual(res.rendered.locals.financeError, 'Invalid fields');
    assert.ok(res.rendered.locals.fieldErrors.taxRate);
  });

  it('keeps settings accessible with historyError when listFinanceSettingHistory fails', async () => {
    mockListHistory = async () => {
      throw new Error('History query failed');
    };

    const req = {
      session: { user: { userId: 1, fullName: 'Owner', role: 'OWNER' }, csrfToken: 'a'.repeat(64) },
      query: {},
      accepts: (type) => (type === 'html' ? 'html' : false),
    };
    const res = createMockRes();
    await controller.getFinanceSettings(req, res, (err) => {
      throw err;
    });

    assert.strictEqual(res.rendered.view, 'finance/settings');
    assert.ok(res.rendered.locals.settings);
    assert.ok(res.rendered.locals.historyError);

    const jsonReq = {
      session: { user: { userId: 3, fullName: 'Accounts', role: 'ACCOUNTS' } },
      query: {},
      accepts: () => false,
    };
    const jsonRes = createMockRes();
    await controller.getFinanceSettings(jsonReq, jsonRes, (err) => {
      throw err;
    });
    assert.ok(jsonRes.jsonPayload.settings);
    assert.strictEqual(jsonRes.jsonPayload.history, null);
    assert.ok(jsonRes.jsonPayload.historyError);
  });

  it('forwards settings retrieval errors to next(err) without hiding them', async () => {
    mockGetSettings = async () => {
      throw new Error('Settings DB failure');
    };

    const req = {
      session: { user: { userId: 1, fullName: 'Owner', role: 'OWNER' } },
      query: {},
      accepts: (type) => (type === 'html' ? 'html' : false),
    };
    const res = createMockRes();
    let forwardedErr = null;
    await controller.getFinanceSettings(req, res, (err) => {
      forwardedErr = err;
    });

    assert.ok(forwardedErr);
    assert.strictEqual(forwardedErr.message, 'Settings DB failure');
  });
});
