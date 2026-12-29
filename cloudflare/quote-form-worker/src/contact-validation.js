// Shared contact endpoint: only these two submission types are supported.
export const MAX_BODY_BYTES = 96 * 1024;
export const SUBMISSION_TYPE = Object.freeze({ QUOTE: 'quote', FEEDBACK: 'feedback' });
export const CONTACT_ACTIONS = Object.freeze({ quote: 'quote_form', feedback: 'feedback_form' });
export const QUOTE_SERVICES = Object.freeze([
  'Property Photography and Video',
  'Roof, Exterior and Storm Damage Inspections',
  'Construction Progress Updates',
  'Business and Social Media Content',
  'Land, Plot and Site Mapping',
  'Agriculture and Rural Property Visuals',
  'Tourism and Destination Visuals',
  '3D Site Models and Measurements',
  'Stockpile Volume Estimates',
  'Interactive Aerial Visitor Guides',
  'Community support / charity enquiry',
  'Not sure — need advice',
]);

const COMMON = {
  fullName: 120, email: 254, website: 200, turnstileToken: 2048,
  'cf-turnstile-response': 2048, submittedFrom: 2048,
};
const QUOTE = {
  phone: 40, businessName: 160, service: 160, projectLocation: 300,
  preferredDate: 10, projectDetails: 12000, referenceNotes: 4000,
};
const FEEDBACK = { feedbackMessage: 4000 };
const MULTILINE = new Set(['projectDetails', 'feedbackMessage']);
const EMAIL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export class ContactValidationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const invalid = (message = 'Invalid request payload.') => new ContactValidationError(message);
const tooLarge = () => new ContactValidationError('Your request is too large.', 413);

// Enforce the byte cap before parsing JSON or multipart data, even if the
// caller omits Content-Length or streams the body. No files are supported.
async function readBoundedBody(request) {
  const declaredLength = request.headers.get('Content-Length');
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength)) throw invalid();
    if (Number(declaredLength) > MAX_BODY_BYTES) throw tooLarge();
  }
  if (!request.body) throw invalid();
  const reader = request.body.getReader();
  let count = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(count);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function normalizeField(name, value, limit) {
  if (typeof value !== 'string') throw invalid('Form fields must contain text only.');
  if (value.length > limit) throw invalid('One or more form fields are too long.');
  const multiline = MULTILINE.has(name);
  // Disallow header/control injection and non-text payloads. Preserve normal
  // punctuation and newlines in plain-text messages; don't turn them into HTML.
  const forbidden = multiline
    ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/
    : /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
  if (forbidden.test(value)) throw invalid('Form fields contain invalid characters.');
  return (multiline ? value.replace(/\r\n?/g, '\n') : value).trim();
}

function normalizeType(fields) {
  // Existing cached website quote clients omit the discriminator. It remains
  // strictly quote-only in that case; a feedback field will not be accepted.
  if (!fields.has('submissionType')) return SUBMISSION_TYPE.QUOTE;
  const submissionType = fields.get('submissionType');
  if (submissionType !== SUBMISSION_TYPE.QUOTE && submissionType !== SUBMISSION_TYPE.FEEDBACK) {
    throw invalid('Invalid form type.');
  }
  return submissionType;
}

function validateEmail(value) {
  const [local] = value.split('@');
  return EMAIL_PATTERN.test(value) && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..');
}

export async function parseContactRequest(request) {
  const contentType = request.headers.get('Content-Type') || '';
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
  if (!['multipart/form-data', 'application/x-www-form-urlencoded', 'application/json'].includes(mediaType)) {
    throw new ContactValidationError('Unsupported request format.', 415);
  }
  const bytes = await readBoundedBody(request);
  const body = new Response(bytes, { headers: { 'Content-Type': contentType } });
  const fields = new Map();
  try {
    if (mediaType === 'application/json') {
      const parsed = await body.json();
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid();
      for (const [name, value] of Object.entries(parsed)) fields.set(name, value);
    } else {
      const formData = await body.formData();
      for (const [name, value] of formData.entries()) {
        if (fields.has(name)) throw invalid('Duplicate form field.');
        fields.set(name, value);
      }
    }
  } catch (error) {
    if (error instanceof ContactValidationError) throw error;
    throw invalid();
  }

  const submissionType = normalizeType(fields);
  const allowed = { ...COMMON, ...(submissionType === SUBMISSION_TYPE.FEEDBACK ? FEEDBACK : QUOTE) };
  const payload = { submissionType };
  for (const [name, value] of fields) {
    if (name === 'submissionType') continue;
    if (!Object.hasOwn(allowed, name)) throw invalid('Unexpected form field.');
    payload[name] = normalizeField(name, value, allowed[name]);
  }
  for (const field of Object.keys(allowed)) payload[field] ??= '';
  if (!payload.fullName) throw invalid('Full name is required.');
  if (!validateEmail(payload.email)) throw invalid('Please provide a valid email address.');
  if (payload.website) throw invalid('Spam submission rejected.');
  if (!payload.turnstileToken) throw invalid('Human verification token is missing.');
  if (payload['cf-turnstile-response'] && payload['cf-turnstile-response'] !== payload.turnstileToken) {
    throw invalid('Invalid human verification token.');
  }
  if (submissionType === SUBMISSION_TYPE.FEEDBACK) {
    if (!payload.feedbackMessage) throw invalid('Please enter your feedback.');
  } else {
    if (!QUOTE_SERVICES.includes(payload.service)) throw invalid('Please select a service.');
    if (!payload.projectLocation) throw invalid('Project location is required.');
    if (!payload.projectDetails) throw invalid('Project details are required.');
    if (payload.preferredDate) {
      const date = new Date(`${payload.preferredDate}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.preferredDate) || Number.isNaN(date.getTime()) ||
        date.toISOString().slice(0, 10) !== payload.preferredDate) throw invalid('Please provide a valid preferred date.');
    }
  }
  return payload;
}

export function verifyContactChallenge(result, submissionType, allowedOrigins, origin) {
  if (result?.success !== true || result.action !== CONTACT_ACTIONS[submissionType] || typeof result.hostname !== 'string') return false;
  const hostnames = new Set(allowedOrigins.flatMap((value) => {
    try { return [new URL(value).hostname]; } catch { return []; }
  }));
  if (!hostnames.has(result.hostname)) return false;
  if (origin) {
    try { if (new URL(origin).hostname !== result.hostname) return false; } catch { return false; }
  }
  return true;
}
