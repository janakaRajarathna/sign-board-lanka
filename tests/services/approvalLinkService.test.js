'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

// Stub database pool so unit tests never touch PostgreSQL or Live DB
const dbModulePath = require.resolve('../../src/config/database');
require.cache[dbModulePath] = {
  id: dbModulePath,
  filename: dbModulePath,
  loaded: true,
  exports: {
    query: async () => ({ rows: [] }),
    connect: async () => { throw new Error('Unexpected DB connect in unit test'); },
  },
};

const {
  generateRawToken,
  isValidTokenFormat,
  hashApprovalToken,
  createOrRotateApprovalLink,
  resolvePublicLinkByToken,
  submitPublicDecision,
  ApprovalLinkError,
} = require('../../src/services/approvalLinkService');
const { hashAuditIp } = require('../../src/middleware/rateLimiters');

describe('approvalLinkService & HMAC audit IP hashing', () => {
  it('generates 256-bit cryptographically random hex tokens and deterministic SHA-256 hashes', () => {
    const t1 = generateRawToken();
    const t2 = generateRawToken();
    assert.notEqual(t1, t2);
    assert.equal(isValidTokenFormat(t1), true);
    assert.equal(isValidTokenFormat('short'), false);
    assert.equal(isValidTokenFormat('Z'.repeat(64)), false);

    const h1 = hashApprovalToken(t1);
    assert.match(h1, /^[0-9a-f]{64}$/);
    assert.notEqual(h1, t1);
    assert.equal(hashApprovalToken('invalid'), null);
  });

  it('enforces OWNER-only for DESIGN links and OWNER/ACCOUNTS for QUOTATION links', async () => {
    await assert.rejects(
      () => createOrRotateApprovalLink({ userId: 2, role: 'ACCOUNTS', resourceType: 'DESIGN', resourceId: 1, baseUrl: 'http://localhost:3000' }),
      (err) => err instanceof ApprovalLinkError && err.statusCode === 403
    );

    await assert.rejects(
      () => createOrRotateApprovalLink({ userId: 3, role: 'PROJECT_MANAGER', resourceType: 'DESIGN', resourceId: 1, baseUrl: 'http://localhost:3000' }),
      (err) => err instanceof ApprovalLinkError && err.statusCode === 403
    );

    await assert.rejects(
      () => createOrRotateApprovalLink({ userId: 3, role: 'PROJECT_MANAGER', resourceType: 'QUOTATION', resourceId: 1, baseUrl: 'http://localhost:3000' }),
      (err) => err instanceof ApprovalLinkError && err.statusCode === 403
    );
  });

  it('rejects malformed tokens generically without hitting DB lookup', async () => {
    const res = await resolvePublicLinkByToken('not-a-valid-token');
    assert.equal(res, null);

    const decRes = await submitPublicDecision({ rawToken: 'not-a-valid-token', decision: 'APPROVE' });
    assert.equal(decRes.ok, false);
    assert.equal(decRes.reason, 'INVALID');
  });

  it('requires comment when rejecting or requesting revision', async () => {
    const token = generateRawToken();
    const res1 = await submitPublicDecision({ rawToken: token, decision: 'REJECT', comment: '   ' });
    assert.equal(res1.ok, false);
    assert.equal(res1.reason, 'COMMENT_REQUIRED');

    const res2 = await submitPublicDecision({ rawToken: token, decision: 'REQUEST_REVISION', comment: '' });
    assert.equal(res2.ok, false);
    assert.equal(res2.reason, 'COMMENT_REQUIRED');
  });

  it('rejects unknown decision verbs', async () => {
    const token = generateRawToken();
    const res = await submitPublicDecision({ rawToken: token, decision: 'DELETE_ALL' });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'INVALID_DECISION');
  });

  it('computes HMAC-SHA256 IP audit hashes without storing raw IPs', () => {
    const prev = process.env.AUDIT_IP_HMAC_SECRET;
    process.env.AUDIT_IP_HMAC_SECRET = 'test-hmac-secret-value';
    try {
      const h1 = hashAuditIp('192.0.2.10');
      const h2 = hashAuditIp('192.0.2.10');
      const h3 = hashAuditIp('192.0.2.11');
      assert.match(h1, /^[0-9a-f]{64}$/);
      assert.equal(h1, h2);
      assert.notEqual(h1, h3);
      assert.ok(!h1.includes('192.0.2.10'));
    } finally {
      if (prev === undefined) delete process.env.AUDIT_IP_HMAC_SECRET;
      else process.env.AUDIT_IP_HMAC_SECRET = prev;
    }
  });
});
