'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { PdfRenderer } = require('../../src/services/pdfService');

function createMockRenderer({ onPdfStart, onPdfEnd } = {}) {
  const renderer = new PdfRenderer();
  let inFlight = 0;
  let maxConcurrent = 0;
  const order = [];

  renderer._getBrowser = async () => ({
    isConnected: () => true,
    newContext: async () => ({
      newPage: async () => ({
        setDefaultTimeout() {},
        async route() {},
        async setContent() {},
        async pdf() {
          inFlight += 1;
          if (inFlight > maxConcurrent) {
            maxConcurrent = inFlight;
          }
          if (onPdfStart) {
            await onPdfStart(inFlight);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight -= 1;
          if (onPdfEnd) {
            onPdfEnd();
          }
          return Buffer.from('%PDF-1.4');
        },
      }),
      async close() {},
    }),
  });

  return {
    renderer,
    getMaxConcurrent: () => maxConcurrent,
    order,
  };
}

describe('PdfRenderer concurrency control', () => {
  it('serializes multiple queued jobs with strict single-job rendering', async () => {
    const { renderer, getMaxConcurrent } = createMockRenderer();
    const completionOrder = [];

    const jobs = [1, 2, 3, 4].map((id) =>
      renderer.renderHtmlToA4Pdf(`<html><body>${id}</body></html>`).then((buf) => {
        completionOrder.push(id);
        return buf;
      })
    );

    const results = await Promise.all(jobs);
    assert.equal(results.length, 4);
    assert.equal(getMaxConcurrent(), 1);
    assert.deepStrictEqual(completionOrder, [1, 2, 3, 4]);
    assert.equal(renderer._activeJobs, 0);
  });

  it('keeps _activeJobs at 1 when a new request arrives synchronously while a queued job is being resumed', async () => {
    const { renderer, getMaxConcurrent } = createMockRenderer();
    const completionOrder = [];

    // Job 1 acquires slot immediately; Job 2 is queued.
    const job1 = renderer.renderHtmlToA4Pdf('<html><body>1</body></html>').then(() => {
      completionOrder.push(1);
    });
    const job2 = renderer.renderHtmlToA4Pdf('<html><body>2</body></html>').then(() => {
      completionOrder.push(2);
    });

    // Wait for job1 to enter pdf() and yield, then spy on _releaseSlot
    await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(renderer._activeJobs, 1);
    assert.equal(renderer._queue.length, 1);

    let job3 = null;
    const origRelease = renderer._releaseSlot.bind(renderer);
    renderer._releaseSlot = () => {
      origRelease();
      // Immediately after _releaseSlot() resumes Job 2 (before Job 2's microtask runs),
      // _activeJobs must still be 1 so Job 3 cannot bypass the queue.
      if (!job3) {
        assert.equal(renderer._activeJobs, 1);
        job3 = renderer.renderHtmlToA4Pdf('<html><body>3</body></html>').then(() => {
          completionOrder.push(3);
        });
      }
    };

    await job1;
    await job2;
    await job3;

    assert.equal(getMaxConcurrent(), 1);
    assert.deepStrictEqual(completionOrder, [1, 2, 3]);
    assert.equal(renderer._activeJobs, 0);
  });
});
