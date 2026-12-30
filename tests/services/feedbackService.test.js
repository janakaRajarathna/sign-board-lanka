'use strict';

process.env.PGHOST = process.env.PGHOST || 'localhost';
process.env.PGPORT = process.env.PGPORT || '5432';
process.env.PGDATABASE = process.env.PGDATABASE || 'sign_board_lanka_erp';
process.env.PGUSER = process.env.PGUSER || 'signboard_app';
process.env.PGPASSWORD = process.env.PGPASSWORD || 'test';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const feedbackService = require('../../src/services/feedbackService');

describe('feedbackService validation and authorization', () => {
  it('parses ratings strictly between 1 and 5', () => {
    assert.equal(feedbackService.parseRating('5'), 5);
    assert.equal(feedbackService.parseRating(1), 1);
    assert.equal(feedbackService.parseRating(0), null);
    assert.equal(feedbackService.parseRating(6), null);
    assert.equal(feedbackService.parseRating(3.5), null);
    assert.equal(feedbackService.parseRating('abc'), null);
  });

  it('rejects missing/unauthorized users and roles', async () => {
    await assert.rejects(
      () => feedbackService.recordFeedback({ userId: null, role: 'OWNER', projectId: 1, rating: 5 }),
      (err) => err.statusCode === 401
    );
    await assert.rejects(
      () => feedbackService.recordFeedback({ userId: 1, role: 'ACCOUNTS', projectId: 1, rating: 5 }),
      (err) => err.statusCode === 403
    );
  });

  it('validates projectId, rating, and comments length before DB access', async () => {
    await assert.rejects(
      () =>
        feedbackService.recordFeedback({
          userId: 1,
          role: 'OWNER',
          projectId: 'bad',
          rating: 9,
          comments: 'x'.repeat(2005),
        }),
      (err) =>
        err.statusCode === 400 &&
        Boolean(err.fieldErrors.projectId) &&
        Boolean(err.fieldErrors.rating) &&
        Boolean(err.fieldErrors.comments)
    );
  });
});
