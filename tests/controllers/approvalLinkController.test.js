'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const dbPath = require.resolve('../../src/config/database');
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async () => ({ rows: [] }),
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  },
};

const {
  isSafeInternalPath,
  getSafeBackRedirect,
  deriveBaseUrl,
} = require('../../src/controllers/approvalLinkController');
const { ApprovalLinkError } = require('../../src/services/approvalLinkService');

describe('approvalLinkController security helpers', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevBaseUrl = process.env.APP_BASE_URL;

  afterEach(() => {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevBaseUrl === undefined) delete process.env.APP_BASE_URL;
    else process.env.APP_BASE_URL = prevBaseUrl;
  });

  it('rejects protocol-relative // URLs and external referers in getSafeBackRedirect', () => {
    assert.equal(isSafeInternalPath('/designs/10'), true);
    assert.equal(isSafeInternalPath('//evil.example/phish'), false);
    assert.equal(isSafeInternalPath('/\\evil.example'), false);

    assert.equal(
      getSafeBackRedirect({ get: () => '//evil.example/phish' }),
      null
    );
    assert.equal(
      getSafeBackRedirect({ get: () => 'https://evil.example/designs/10' }),
      null
    );
    assert.equal(
      getSafeBackRedirect({
        get: (h) => (h === 'referer' ? 'https://erp.example.com/designs/10?ok=1' : 'erp.example.com'),
      }),
      '/designs/10?ok=1'
    );
  });

  it('fails closed in production when APP_BASE_URL is missing and never trusts arbitrary Host headers', () => {
    delete process.env.APP_BASE_URL;
    process.env.NODE_ENV = 'production';

    assert.throws(
      () => deriveBaseUrl({ protocol: 'https', get: () => 'attacker.example.com' }),
      (err) => err instanceof ApprovalLinkError && err.code === 'MISSING_BASE_URL'
    );

    process.env.NODE_ENV = 'development';
    assert.throws(
      () => deriveBaseUrl({ protocol: 'http', get: () => 'attacker.example.com' }),
      (err) => err instanceof ApprovalLinkError && err.code === 'MISSING_BASE_URL'
    );

    assert.equal(
      deriveBaseUrl({ protocol: 'http', get: () => 'localhost:3000' }),
      'http://localhost:3000'
    );
  });
});
