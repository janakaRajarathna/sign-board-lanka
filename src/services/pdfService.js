'use strict';

const fs = require('fs');
const { chromium } = require('playwright-core');

const DEFAULT_IDLE_CLOSE_MS = 60 * 1000;
const PDF_TIMEOUT_MS = 30 * 1000;

const CHROME_CANDIDATES = [
  () => process.env.PDF_CHROME_EXECUTABLE_PATH,
  () => (process.platform === 'win32' ? `${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe` : null),
  () => (process.platform === 'win32' && process.env['ProgramFiles(x86)'] ? `${process.env['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe` : null),
  () => (process.platform === 'win32' && process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : null),
  () => (process.platform === 'linux' ? '/usr/bin/google-chrome' : null),
  () => (process.platform === 'linux' ? '/usr/bin/chromium' : null),
  () => (process.platform === 'linux' ? '/usr/bin/chromium-browser' : null),
];

function detectChromeExecutablePath() {
  for (const fn of CHROME_CANDIDATES) {
    const candidate = fn();
    if (candidate && typeof candidate === 'string' && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

class PdfRenderer {
  constructor() {
    this._browser = null;
    this._launching = null;
    this._idleTimer = null;
    this._activeJobs = 0;
    this._queue = [];
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _scheduleIdleClose() {
    this._clearIdleTimer();
    if (this._activeJobs > 0 || !this._browser) {
      return;
    }
    this._idleTimer = setTimeout(() => {
      this.close().catch(() => {});
    }, DEFAULT_IDLE_CLOSE_MS);
    if (typeof this._idleTimer.unref === 'function') {
      this._idleTimer.unref();
    }
  }

  async _getBrowser() {
    this._clearIdleTimer();
    if (this._browser && this._browser.isConnected()) {
      return this._browser;
    }
    if (this._launching) {
      return this._launching;
    }

    const executablePath = detectChromeExecutablePath();
    if (!executablePath) {
      throw new Error('No compatible Chrome/Chromium executable found. Set PDF_CHROME_EXECUTABLE_PATH.');
    }

    this._launching = chromium.launch({
      executablePath,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
      ],
    });

    try {
      this._browser = await this._launching;
      this._browser.on('disconnected', () => {
        this._browser = null;
        this._clearIdleTimer();
      });
      return this._browser;
    } finally {
      this._launching = null;
    }
  }

  async _acquireSlot() {
    if (this._activeJobs === 0) {
      this._activeJobs += 1;
      return;
    }
    await new Promise((resolve) => this._queue.push(resolve));
  }

  _releaseSlot() {
    if (this._queue.length > 0) {
      // Transfer the existing active slot directly to the next queued job
      // so _activeJobs never drops to 0 while a resumed job is pending microtask execution.
      const next = this._queue.shift();
      next();
      return;
    }
    this._activeJobs = Math.max(0, this._activeJobs - 1);
    this._scheduleIdleClose();
  }

  /**
   * Renders a self-contained HTML string to an A4 PDF Buffer.
   * Uses a single serialized browser context to keep memory footprint low on 8 GB RAM hosts.
   * Network requests are aborted so untrusted/external resources can never be fetched.
   */
  async renderHtmlToA4Pdf(html, { headerTemplate, footerTemplate, displayHeaderFooter = false } = {}) {
    if (typeof html !== 'string' || html.trim() === '') {
      throw new Error('HTML content is required for PDF generation.');
    }

    await this._acquireSlot();
    let context = null;
    try {
      const browser = await this._getBrowser();
      context = await browser.newContext({
        javaScriptEnabled: false,
        bypassCSP: false,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(PDF_TIMEOUT_MS);

      // Block all outbound network requests from PDF rendering context
      await page.route('**/*', (route) => {
        const url = route.request().url();
        if (url.startsWith('data:') || url.startsWith('about:')) {
          return route.continue();
        }
        return route.abort();
      });

      await page.setContent(html, { waitUntil: 'load', timeout: PDF_TIMEOUT_MS });

      const pdfBuffer = await page.pdf({
        format: 'A4',
        printBackground: true,
        preferCSSPageSize: true,
        displayHeaderFooter,
        headerTemplate: headerTemplate || '<span></span>',
        footerTemplate: footerTemplate || '<span></span>',
        margin: {
          top: '12mm',
          right: '12mm',
          bottom: '14mm',
          left: '12mm',
        },
      });

      return Buffer.from(pdfBuffer);
    } finally {
      if (context) {
        await context.close().catch(() => {});
      }
      this._releaseSlot();
    }
  }

  async close() {
    this._clearIdleTimer();
    const browser = this._browser;
    this._browser = null;
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

const pdfRenderer = new PdfRenderer();

module.exports = {
  PdfRenderer,
  detectChromeExecutablePath,
  renderHtmlToA4Pdf: (html, opts) => pdfRenderer.renderHtmlToA4Pdf(html, opts),
  closePdfBrowser: () => pdfRenderer.close(),
};
