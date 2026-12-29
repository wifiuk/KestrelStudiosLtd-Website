/** Isolated browser acceptance against the built public contact page and actual
 * Worker handler. CAPTCHA, provider email and OfficeApp are deterministic stubs;
 * no real requests or credentials ever leave this test. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, stat, readdir } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import worker from '../cloudflare/quote-form-worker/src/index.js';

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const origin = 'http://127.0.0.1:4321';
const dist = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
const env = {
  ALLOWED_ORIGIN: origin, TURNSTILE_SECRET_KEY: 'fixture-only',
  FORWARD_EMAIL_API_TOKEN: 'not-a-real-token', FORWARD_EMAIL_FROM_EMAIL: 'office@example.invalid', QUOTE_TO_EMAIL: 'inbox@example.invalid',
  OFFICEAPP_QUOTE_WEBHOOK_URL: 'https://office.example.invalid/api/webhooks/website-quote', OFFICEAPP_QUOTE_WEBHOOK_SECRET: 'fixture-only',
  CF_ACCESS_CLIENT_ID: 'fixture-only', CF_ACCESS_CLIENT_SECRET: 'fixture-only',
  CONTACT_FORM_LIMITER: { async limit() { return { success: true }; } },
};
const emailRequests = [];
const quoteRequests = [];
const contactRequests = [];
const usedTokens = new Set();
let failNextDelivery = false;
const originalFetch = globalThis.fetch;
// Stub the server's outbound networking. Never fall through to originalFetch.
globalThis.fetch = async (destination, options) => {
  const url = String(destination);
  if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
    const token = options.body.get('response');
    const action = token.startsWith('fixture-quote_form-') ? 'quote_form' : token.startsWith('fixture-feedback_form-') ? 'feedback_form' : '';
    const success = Boolean(action) && !usedTokens.has(token);
    usedTokens.add(token);
    return new Response(JSON.stringify({ success, action, hostname: '127.0.0.1' }));
  }
  if (url === 'https://api.forwardemail.net/v1/emails') {
    emailRequests.push(new URLSearchParams(options.body));
    if (failNextDelivery) { failNextDelivery = false; return new Response('', { status: 503 }); }
    return new Response('{}');
  }
  if (url === env.OFFICEAPP_QUOTE_WEBHOOK_URL) {
    quoteRequests.push(JSON.parse(options.body));
    return new Response('{}');
  }
  throw new Error('Unexpected external request in contact acceptance test');
};

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if (url.pathname === '/contact-test') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = new Headers({ ...req.headers, 'CF-Connecting-IP': '192.0.2.10' });
      const input = new Request(url.href, { method: req.method, headers,
        ...(!['GET', 'HEAD'].includes(req.method) ? { body: Buffer.concat(chunks) } : {}) });
      if (req.method === 'POST') contactRequests.push(Object.fromEntries((await input.clone().formData()).entries()));
      const response = await worker.fetch(input, env);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    let path = resolve(dist, `.${decodeURIComponent(url.pathname)}`);
    if (path !== dist && !path.startsWith(`${dist}${sep}`)) { res.writeHead(404); res.end(); return; }
    if ((await stat(path)).isDirectory()) path = resolve(path, 'index.html');
    res.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream' });
    res.end(await readFile(path));
  } catch (_error) { if (!res.headersSent) res.writeHead(404); res.end(); }
});

// The browser receives separate, synthetic widget IDs/tokens scoped to actions.
// Resetting one widget changes only its own token. No real CAPTCHA is solved.
const widgetStub = `(() => {
  const widgets = new Map(); let next = 0;
  window.contactFixture = { widgets, resets: [] };
  const callbackName = new URL(document.currentScript.src).searchParams.get('onload');
  window.turnstile = {
    ready() { throw new Error('Async Turnstile must not call ready()'); },
    render(container, options) {
      const id = 'fixture-widget-' + (++next);
      widgets.set(id, { action: options.action, token: 'fixture-' + options.action + '-' + crypto.randomUUID() });
      const marker = document.createElement('div');
      marker.dataset.fixtureWidget = options.action;
      marker.textContent = 'Test human check'; container.append(marker);
      return id;
    },
    getResponse(id) { return widgets.get(id).token; },
    reset(id) { const widget = widgets.get(id); window.contactFixture.resets.push(widget.action); widget.token = 'fixture-' + widget.action + '-' + (++next); },
  };
  if (!callbackName || typeof window[callbackName] !== 'function') throw new Error('Turnstile onload callback must be present before API execution');
  // Deliberately deferred past acquisition of window.turnstile: the real
  // asynchronous script is not safe to render until its callback fires.
  setTimeout(() => window[callbackName](), 50);
})();`;

let browser;
try {
  await new Promise((accept, reject) => { server.once('error', reject); server.listen(4321, '127.0.0.1', accept); });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.origin === 'https://challenges.cloudflare.com' && url.pathname === '/turnstile/v0/api.js') {
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: widgetStub });
    }
    return route.abort();
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(`${origin}/quote/`);
  await page.locator('[data-fixture-widget="quote_form"]').waitFor();
  await page.locator('[data-fixture-widget="feedback_form"]').waitFor();
  const quoteBox = await page.locator('#quote-form').boundingBox();
  const feedbackBox = await page.locator('#feedback').boundingBox();
  assert.ok(quoteBox && feedbackBox && feedbackBox.x > quoteBox.x + quoteBox.width - 1, 'Desktop feedback must be in right-hand column');
  assert.equal(await page.locator('#feedback-form [name="service"]').count(), 0);
  assert.equal(await page.locator('#feedback-form [name="projectLocation"]').count(), 0);

  // Native required-field checks must not result in an HTTP submission.
  await page.locator('#feedback-submit').click();
  assert.equal(contactRequests.length, 0);
  await page.locator('#feedback-name').fill('UAT Visitor');
  await page.locator('#feedback-email').fill('visitor@example.invalid');
  await page.locator('#feedback-message').fill('Helpful website. <script>not HTML</script>');
  const quoteWidget = await page.locator('#quote-form [data-contact-turnstile]').getAttribute('data-widget-id');
  const feedbackWidget = await page.locator('#feedback-form [data-contact-turnstile]').getAttribute('data-widget-id');
  assert.notEqual(quoteWidget, feedbackWidget);
  const originalQuoteToken = await page.evaluate((id) => window.contactFixture.widgets.get(id).token, quoteWidget);
  failNextDelivery = true;
  await page.locator('#feedback-submit').click();
  await page.locator('#feedback-form-error:not(.hidden)').waitFor();
  assert.match(await page.locator('#feedback-form-error').innerText(), /could not send/i);
  assert.deepEqual(await page.evaluate(() => window.contactFixture.resets), ['feedback_form']);
  assert.equal(await page.evaluate((id) => window.contactFixture.widgets.get(id).token, quoteWidget), originalQuoteToken);
  assert.equal(quoteRequests.length, 0);
  await page.locator('#feedback-submit').click();
  await page.locator('#feedback-success:not(.hidden)').waitFor();
  assert.match(await page.locator('#feedback-success').innerText(), /Thank you for your feedback/);
  assert.equal(quoteRequests.length, 0);
  assert.equal(emailRequests.length, 2); // one rejected, one accepted, both stubbed
  assert.equal(emailRequests[1].get('subject'), 'Website feedback');
  assert.equal(emailRequests[1].get('to'), env.QUOTE_TO_EMAIL);
  assert.equal(emailRequests[1].has('html'), false);
  assert.match(emailRequests[1].get('text'), /<script>not HTML<\/script>/);
  assert.deepEqual(Object.keys(contactRequests[1]).sort(), ['email', 'feedbackMessage', 'fullName', 'submissionType', 'submittedFrom', 'turnstileToken', 'website'].sort());
  assert.notEqual(contactRequests[0].turnstileToken, contactRequests[1].turnstileToken);

  // The old quote workflow remains independently usable after feedback.
  await page.locator('#quote-full-name').fill('UAT Quoter');
  await page.locator('#quote-email').fill('quoter@example.invalid');
  await page.locator('#quote-service').selectOption('Property Photography and Video');
  await page.locator('#quote-location').fill('Synthetic address, Kent');
  await page.locator('#quote-project-details').fill('Synthetic quote enquiry');
  await page.locator('#quote-submit').click();
  await page.locator('#quote-success:not(.hidden)').waitFor();
  assert.equal(quoteRequests.length, 1);
  assert.equal(quoteRequests[0].service, 'Property Photography and Video');
  assert.equal(emailRequests.length, 3);
  assert.equal(contactRequests[2].submissionType, 'quote');
  assert.equal(contactRequests[2].turnstileToken, originalQuoteToken);

  // Exercise all generated public content routes, not just the form page.
  // With the full checkout, also verify image/font/link assets load from the
  // static distribution. External analytics/CAPTCHA still use isolated stubs.
  const expectedPages = [
    '/', '/about/', '/quote/',
    '/services/property-photography-video/',
    '/services/roof-exterior-storm-damage-inspections/',
    '/services/construction-progress-updates/',
    '/services/business-social-media-content/',
    '/services/land-plot-site-mapping/',
    '/services/agriculture-rural-property-visuals/',
    '/services/tourism-destination-visuals/',
    '/services/3d-site-models-measurements/',
    '/services/stockpile-volume-estimates/',
    '/services/interactive-aerial-visitor-guides/',
  ];
  const sitePage = await context.newPage();
  const siteErrors = [];
  sitePage.on('pageerror', error => siteErrors.push(error.message));
  const publishedServices = (await readdir(resolve(dist, 'services'), { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => '/services/' + entry.name + '/').sort();
  assert.deepEqual(publishedServices, expectedPages.filter(path => path.startsWith('/services/')).sort());
  for (const path of expectedPages) {
    const response = await sitePage.goto(origin + path);
    assert.equal(response.status(), 200, path);
    assert.ok((await sitePage.title()).length > 0, path);
    assert.ok(await sitePage.locator('nav').isVisible(), path);
    assert.ok((await sitePage.locator('body').innerText()).length > 200, path);
    assert.ok(await sitePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Desktop overflow: ' + path);
    if (process.env.VERIFY_PUBLIC_ASSETS === '1') {
      // Also load lazy images and fetch local CSS, links and SEO assets directly.
      const internalAssets = await sitePage.evaluate(async () => {
        for (const image of document.images) image.loading = 'eager';
        await Promise.all([...document.images].map(image => image.decode()));
        await document.fonts.ready;
        const urls = [...document.querySelectorAll('a[href], img[src], script[src], link[href], source[src]')]
          .map(element => element.getAttribute('href') || element.getAttribute('src'))
          .filter(value => value && value.startsWith('/') && !value.startsWith('//'));
        const fontPaths = [...document.querySelectorAll('style')]
          .flatMap(element => [...element.textContent.matchAll(/url\(["']?(\/fonts\/[^)"']+)["']?\)/g)].map(match => match[1]));
        return [...new Set([...urls, ...fontPaths])];
      });
      for (const asset of internalAssets) {
        const route = await context.request.get(new URL(asset, origin).href);
        assert.equal(route.status(), 200, path + ': ' + asset);
        await route.dispose();
      }
    }
  }
  await sitePage.goto(origin + '/services/interactive-aerial-visitor-guides/');
  const widget = sitePage.frameLocator('iframe[title*="visitor guide"]');
  assert.equal(await sitePage.locator('iframe[title*="visitor guide"]').getAttribute('sandbox'), '');
  for (const width of [1280, 1024, 610, 480, 390, 320]) {
    await sitePage.setViewportSize({ width, height: 850 });
    assert.ok(await sitePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Service overflow at ' + width);
    for (const stop of ['desk', 'coffee', 'shop', 'entry']) {
      await widget.locator('.pin.' + stop + ' .tag').click();
      assert.ok(await widget.locator('#' + stop + '-detail').isVisible());
      const size = await widget.locator('html').evaluate(el => [el.scrollWidth, el.clientWidth, el.scrollHeight, el.clientHeight]);
      assert.ok(size[0] <= size[1] && size[2] <= size[3], 'Widget overflow at ' + width + ' for ' + stop + ' ' + size);
    }
  }
  await widget.locator('#entry').press('ArrowRight');
  assert.ok(await widget.locator('#desk-detail').isVisible());
  const sample = sitePage.waitForEvent('popup');
  await sitePage.locator('a[href="/guides/farm-open-day/"]').click();
  const standalone = await sample;
  await standalone.locator('.pin.coffee .tag').click();
  assert.ok(await standalone.locator('#coffee-detail').isVisible());
  await standalone.locator('#coffee-detail .go').last().click();
  assert.ok(await standalone.locator('#shop-detail').isVisible());
  await standalone.close();
  await sitePage.locator('a[href="/quote/?service=interactive-aerial-visitor-guides"]').first().click();
  await sitePage.locator('[data-fixture-widget="quote_form"]').waitFor();
  const guideService = 'Interactive Aerial Visitor Guides';
  assert.equal(await sitePage.locator('#quote-service').inputValue(), guideService);
  await sitePage.locator('#quote-full-name').fill('Synthetic Visitor');
  await sitePage.locator('#quote-email').fill('guide@example.invalid');
  await sitePage.locator('#quote-location').fill('Synthetic farm, Kent');
  await sitePage.locator('#quote-project-details').fill('A standalone page and a widget for the farm.');
  await sitePage.locator('#quote-submit').click();
  await sitePage.locator('#quote-success:not(.hidden)').waitFor();
  assert.equal(quoteRequests.length, 2);
  assert.equal(quoteRequests[1].service, guideService);
  assert.deepEqual(siteErrors, [], 'No site runtime errors');
  console.log(`All ${expectedPages.length} main routes rendered. Local assets: ` + (process.env.VERIFY_PUBLIC_ASSETS === '1' ? 'verified' : 'not checked (partial local checkout)'));

  const mobile = await context.newPage({ viewport: { width: 360, height: 800 } });
  await mobile.setViewportSize({ width: 360, height: 800 });
  await mobile.goto(origin + '/');
  await mobile.locator('#mobile-menu-btn').click();
  assert.ok(await mobile.locator('#mobile-menu').isVisible(), 'Mobile navigation opens');
  await mobile.locator('#mobile-menu a[href="/quote"]').filter({ hasText: 'Contact' }).click();
  await mobile.waitForURL(origin + '/quote');
  assert.equal(await mobile.locator('#mobile-menu').isVisible(), false, 'Mobile navigation closes on selection');
  await mobile.locator('[data-fixture-widget="feedback_form"]').waitFor();
  const mobileQuote = await mobile.locator('#quote-form').boundingBox();
  const mobileFeedback = await mobile.locator('#feedback').boundingBox();
  assert.ok(mobileQuote && mobileFeedback && mobileFeedback.y >= mobileQuote.y + mobileQuote.height - 1, 'Mobile feedback must stack below quote');
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'No horizontal overflow on narrow mobile');
  assert.deepEqual(pageErrors, [], 'No async Turnstile initialization errors');
  console.log('Browser acceptance passed: desktop right-hand feedback, mobile stacking, independent widgets, validation, failed send and retry, no feedback lead, quote regression. All outbound calls stubbed.');
} finally {
  await browser?.close();
  await new Promise((accept) => server.close(accept));
  globalThis.fetch = originalFetch;
}
