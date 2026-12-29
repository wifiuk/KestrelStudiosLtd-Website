import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import worker from '../src/index.js';
import { MAX_BODY_BYTES, QUOTE_SERVICES } from '../src/contact-validation.js';

const ORIGIN = 'https://www.kestrelstudios.uk';
const WORKER_URL = 'https://worker.example.invalid';
const EMAIL_ENDPOINT = 'https://api.forwardemail.net/v1/emails';
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const WEBHOOK = 'https://office.example.invalid/api/webhooks/website-quote';
const base = { fullName: 'UAT User', email: 'user@example.invalid', turnstileToken: 'dummy-token', website: '', submittedFrom: `${ORIGIN}/quote/?private=redact-me` };
const quote = { ...base, service: 'Property Photography and Video', projectLocation: 'UAT place', projectDetails: 'UAT project', preferredDate: '2027-01-05' };
const feedback = { ...base, submissionType: 'feedback', feedbackMessage: 'Very helpful, thanks.' };

function envFixture({ rate = true, missingLimiter = false, limiterThrows = false } = {}) {
  const calls = [];
  const env = {
    ALLOWED_ORIGIN: ORIGIN, TURNSTILE_SECRET_KEY: 'test-secret',
    FORWARD_EMAIL_API_TOKEN: 'test-api-token', FORWARD_EMAIL_FROM_EMAIL: 'office@example.invalid', QUOTE_TO_EMAIL: 'inbox@example.invalid',
    OFFICEAPP_QUOTE_WEBHOOK_URL: WEBHOOK, OFFICEAPP_QUOTE_WEBHOOK_SECRET: 'test-webhook-secret',
    CF_ACCESS_CLIENT_ID: 'test-client', CF_ACCESS_CLIENT_SECRET: 'test-client-secret',
  };
  if (!missingLimiter) env.CONTACT_FORM_LIMITER = { async limit(input) {
    calls.push(input);
    if (limiterThrows) throw new Error('unavailable');
    return { success: rate };
  } };
  return { env, calls };
}

function request(payload, { origin = ORIGIN, ip = '192.0.2.1', headers = {}, type = 'application/json', form = false, raw = false } = {}) {
  const h = { ...(origin ? { Origin: origin } : {}), ...(ip ? { 'CF-Connecting-IP': ip } : {}), ...headers };
  if (form) return new Request(WORKER_URL, { method: 'POST', headers: h, body: payload });
  return new Request(WORKER_URL, { method: 'POST', headers: { ...h, 'Content-Type': type }, body: raw ? payload : JSON.stringify(payload) });
}
function responses(t, { action = 'quote_form', hostname = 'www.kestrelstudios.uk', success = true, emailStatus = 200, siteverifyStatus = 200, webhookStatus = 200, emptyEmail = false } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const destination = String(url);
    calls.push({ destination, options });
    if (destination === SITEVERIFY) return new Response(JSON.stringify({ success, action, hostname }), { status: siteverifyStatus });
    if (destination === EMAIL_ENDPOINT) return new Response(emptyEmail ? null : '{}', { status: emailStatus });
    if (destination === WEBHOOK) return new Response('{}', { status: webhookStatus });
    throw new Error(`Unexpected external fetch in fixture: ${destination}`);
  });
  return calls;
}
const destinations = (calls) => calls.map((call) => call.destination);
const run = (payload, options, fixture = envFixture()) => worker.fetch(request(payload, options), fixture.env);

// Regression: the old page sent no type and included the implicit Turnstile field.
test('legacy quote delivers one email and one quote webhook', async (t) => {
  const calls = responses(t);
  const form = new FormData();
  for (const [key, value] of Object.entries({ ...quote, 'cf-turnstile-response': quote.turnstileToken })) form.set(key, value);
  const result = await run(form, { form: true });
  assert.equal(result.status, 200);
  assert.deepEqual(destinations(calls), [SITEVERIFY, EMAIL_ENDPOINT, WEBHOOK]);
  const email = new URLSearchParams(calls[1].options.body);
  assert.match(email.get('subject'), /^New quote request:/);
  assert.equal(email.get('to'), 'inbox@example.invalid');
  assert.equal(email.get('replyTo'), base.email);
  assert.ok(!email.get('text').includes('redact-me'));
  const webhook = JSON.parse(calls[2].options.body);
  assert.equal(webhook.projectLocation, quote.projectLocation);
  assert.equal(webhook.submittedFrom, `${ORIGIN}/quote/`);
  assert.equal(Object.hasOwn(webhook, 'turnstileToken'), false);
});

test('explicit quote remains supported and lead delivery is unchanged', async (t) => {
  const calls = responses(t);
  assert.equal((await run({ ...quote, submissionType: 'quote' })).status, 200);
  assert.equal(destinations(calls).filter((value) => value === WEBHOOK).length, 1);
});

test('feedback sends to fixed configured recipient as plain text and never creates a lead', async (t) => {
  const calls = responses(t, { action: 'feedback_form', emptyEmail: true, emailStatus: 204 });
  const result = await run({ ...feedback, feedbackMessage: '<script>alert(1)</script>\n& thanks', submittedFrom: 'https://attacker.example.invalid/?secret=bad' });
  assert.equal(result.status, 200);
  assert.deepEqual(destinations(calls), [SITEVERIFY, EMAIL_ENDPOINT]);
  const email = new URLSearchParams(calls[1].options.body);
  assert.equal(email.get('subject'), 'Website feedback');
  assert.equal(email.get('to'), 'inbox@example.invalid');
  assert.equal(email.get('replyTo'), base.email);
  assert.equal(email.has('html'), false);
  assert.equal(email.has('attachments'), false);
  assert.match(email.get('text'), /<script>alert\(1\)<\/script>\n& thanks/);
  assert.ok(!email.get('text').includes('attacker.example.invalid'));
  assert.match(email.get('text'), /Feedback:/);
});

test('feedback multipart submission contains only feedback fields', async (t) => {
  const calls = responses(t, { action: 'feedback_form' });
  const form = new FormData();
  for (const [key, value] of Object.entries(feedback)) form.set(key, value);
  assert.equal((await run(form, { form: true })).status, 200);
  assert.deepEqual(destinations(calls), [SITEVERIFY, EMAIL_ENDPOINT]);
});

test('disallowed, malformed or cross-type payloads are refused before CAPTCHA/email/lead', async (t) => {
  const calls = responses(t);
  const cases = [
    { ...feedback, submissionType: 'other' }, { ...feedback, submissionType: '' },
    { ...feedback, submissionType: ['feedback'] }, { ...feedback, submissionType: null },
    { ...feedback, service: quote.service }, { ...feedback, projectLocation: 'smuggled' },
    { ...feedback, submissionType: 'quote' }, { ...feedback, submissionType: undefined },
    { ...quote, service: 'unknown service' }, { ...quote, preferredDate: '2026-02-31' },
    { ...feedback, fullName: { text: 'name' } }, { ...feedback, feedbackMessage: ' ' },
    { ...feedback, feedbackMessage: 'x'.repeat(4001) }, { ...feedback, fullName: 'x'.repeat(121) },
    { ...feedback, email: 'x@example.invalid\r\nBcc: attacker@example.invalid' },
    { ...feedback, email: 'x@example.invalid,other@example.invalid' },
    { ...feedback, fullName: 'Name\r\nBcc: test' }, { ...feedback, feedbackMessage: 'text\u0000bad' },
    { ...feedback, to: 'attacker@example.invalid' }, { ...feedback, html: '<img>' },
    { ...feedback, website: 'bot field' }, { ...feedback, turnstileToken: '' },
    { ...feedback, turnstileToken: 'x'.repeat(2049) },
    { ...feedback, 'cf-turnstile-response': 'different-token' },
    null, [], 'text',
  ];
  for (const payload of cases) assert.equal((await run(payload)).status, 400, JSON.stringify(payload).slice(0, 120));
  assert.equal(calls.length, 0);
});

test('unknown key/prototype field, duplicate discriminators, files, malformed JSON and unsupported types fail', async (t) => {
  const calls = responses(t);
  const form = new FormData();
  for (const [key, value] of Object.entries(feedback)) form.set(key, value);
  form.append('submissionType', 'quote');
  assert.equal((await run(form, { form: true })).status, 400);
  form.delete('submissionType'); form.set('submissionType', 'feedback');
  form.set('feedbackMessage', new Blob(['data']), 'file.txt');
  assert.equal((await run(form, { form: true })).status, 400);
  assert.equal((await run('{ malformed', { raw: true })).status, 400);
  assert.equal((await run('{"__proto__":{"test":1}}', { raw: true })).status, 400);
  assert.equal((await run('text', { raw: true, type: 'text/plain' })).status, 415);
  assert.equal(calls.length, 0);
});

test('declared and streaming body byte limits reject oversized requests', async (t) => {
  const calls = responses(t);
  const huge = 'x'.repeat(MAX_BODY_BYTES + 1);
  assert.equal((await run(huge, { raw: true, headers: { 'Content-Length': String(MAX_BODY_BYTES + 1) } })).status, 413);
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(MAX_BODY_BYTES)); controller.enqueue(new Uint8Array(1)); controller.close(); } });
  const req = new Request(WORKER_URL, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: stream, duplex: 'half' });
  assert.equal((await worker.fetch(req, envFixture().env)).status, 413);
  assert.equal(calls.length, 0);
});

test('rate limiter denial, missing binding or error never reaches an external service', async (t) => {
  const calls = responses(t);
  const denied = envFixture({ rate: false });
  const result = await run(feedback, { headers: { 'X-Forwarded-For': '8.8.8.8' } }, denied);
  assert.equal(result.status, 429);
  assert.equal(result.headers.get('Retry-After'), '60');
  assert.deepEqual(denied.calls, [{ key: 'kestrel-contact:192.0.2.1' }]);
  assert.equal((await run(quote, {}, envFixture({ missingLimiter: true }))).status, 500);
  assert.equal((await run(feedback, {}, envFixture({ limiterThrows: true }))).status, 503);
  assert.equal(calls.length, 0);
});

test('rate limiter is shared across both types and untrusted forwarding does not select a bucket', async (t) => {
  const calls = responses(t);
  const fixture = envFixture({ rate: false });
  await run(quote, { ip: '', headers: { 'X-Forwarded-For': '1.1.1.1' } }, fixture);
  await run(feedback, { ip: '', headers: { 'X-Forwarded-For': '2.2.2.2' } }, fixture);
  assert.deepEqual(fixture.calls, [{ key: 'kestrel-contact:unknown' }, { key: 'kestrel-contact:unknown' }]);
  assert.equal(calls.length, 0);
});

test('disallowed origin and CORS preflight rejected before rate limit and remote requests', async (t) => {
  const calls = responses(t);
  const fixture = envFixture();
  assert.equal((await run(feedback, { origin: 'https://bad.example.invalid' }, fixture)).status, 403);
  const preflight = new Request(WORKER_URL, { method: 'OPTIONS', headers: { Origin: 'https://bad.example.invalid' } });
  assert.equal((await worker.fetch(preflight, fixture.env)).status, 403);
  assert.deepEqual(fixture.calls, []);
  assert.equal(calls.length, 0);
});

for (const [label, options] of Object.entries({
  'failed captcha': { success: false }, 'wrong action': { action: 'quote_form' },
  'wrong hostname': { hostname: 'attacker.example.invalid', action: 'feedback_form' },
  'wrong origin hostname': { hostname: 'kestrelstudios.uk', action: 'feedback_form' },
})) test(`${label} cannot send feedback or lead`, async (t) => {
  const calls = responses(t, options);
  assert.equal((await run(feedback)).status, 400);
  assert.deepEqual(destinations(calls), [SITEVERIFY]);
});

test('feedback CAPTCHA action cannot authorise quote creation', async (t) => {
  const calls = responses(t, { action: 'feedback_form' });
  assert.equal((await run(quote)).status, 400);
  assert.deepEqual(destinations(calls), [SITEVERIFY]);
});

test('CAPTCHA upstream error fails without delivery', async (t) => {
  const calls = responses(t, { siteverifyStatus: 503 });
  assert.equal((await run(quote)).status, 502);
  assert.deepEqual(destinations(calls), [SITEVERIFY]);
});

test('delivery failure never returns success or calls webhook', async (t) => {
  const calls = responses(t, { action: 'feedback_form', emailStatus: 502 });
  assert.equal((await run(feedback)).status, 502);
  assert.deepEqual(destinations(calls), [SITEVERIFY, EMAIL_ENDPOINT]);
});

test('quote webhook failure retains existing successful-email behaviour', async (t) => {
  const calls = responses(t, { webhookStatus: 503 });
  assert.equal((await run(quote)).status, 200);
  assert.deepEqual(destinations(calls), [SITEVERIFY, EMAIL_ENDPOINT, WEBHOOK]);
});

test('visitor guide enquiries reach the quote inbox and OfficeApp with their service name', async (t) => {
  const calls = responses(t);
  const service = 'Interactive Aerial Visitor Guides';
  const result = await run({ ...quote, submissionType: 'quote', service });
  assert.equal(result.status, 200);
  assert.deepEqual(destinations(calls), [SITEVERIFY, EMAIL_ENDPOINT, WEBHOOK]);
  assert.ok(new URLSearchParams(calls[1].options.body).get('subject').includes(service));
  assert.equal(JSON.parse(calls[2].options.body).service, service);
});

test('the quote service allowlist matches current labels plus the staged visitor guide', () => {
  const serviceSource = readFileSync(new URL('../../../src/data/services.ts', import.meta.url), 'utf8');
  const current = [...serviceSource.matchAll(/^    title: '(.*?)',$/gm)].map((match) => match[1]);
  const staged = [...current, 'Interactive Aerial Visitor Guides'];
  assert.deepEqual(QUOTE_SERVICES.slice(0, staged.length), staged);
  assert.equal(QUOTE_SERVICES.length, staged.length + 2);
});
