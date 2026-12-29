import { ContactValidationError, SUBMISSION_TYPE, parseContactRequest, verifyContactChallenge } from './contact-validation.js';

const json = (body, init = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...init.headers,
    },
  });

const getAllowedOrigins = (env) => {
  const configured = String(env.ALLOWED_ORIGINS || env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const expanded = new Set(configured);

  for (const value of configured) {
    if (value === 'https://www.kestrelstudios.uk') {
      expanded.add('https://kestrelstudios.uk');
    }
    if (value === 'https://kestrelstudios.uk') {
      expanded.add('https://www.kestrelstudios.uk');
    }
  }

  return [...expanded];
};

const isOriginAllowed = (origin, allowedOrigins) =>
  !origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin);

const buildCorsHeaders = (origin, allowedOrigins) => {
  const allowOrigin = allowedOrigins.includes(origin)
    ? origin
    : allowedOrigins[0] || '*';

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
};

const sanitize = (value) => String(value ?? '').trim();
// Only Cloudflare's client IP is trusted; never use an arbitrary X-Forwarded-For
// header as the rate-limit key. Missing or malformed IPs share a bounded bucket.
const getClientIp = (request) => {
  const ip = request.headers.get('CF-Connecting-IP') || '';
  return /^[a-f0-9:.]{1,64}$/i.test(ip) ? ip : '';
};

const getQuoteLocationSuggestions = async ({ apiKey, query }) => {
  const trimmedQuery = sanitize(query);
  if (!apiKey || trimmedQuery.length < 3) {
    return [];
  }

  const response = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
      'x-goog-fieldmask': 'suggestions.placePrediction.placeId,suggestions.placePrediction.text.text,suggestions.placePrediction.structuredFormat.mainText.text,suggestions.placePrediction.structuredFormat.secondaryText.text',
    },
    body: JSON.stringify({
      input: trimmedQuery,
      languageCode: 'en-GB',
    }),
  });

  if (!response.ok) {
    return [];
  }

  const payload = await response.json();
  const dedupe = new Set();

  return (payload.suggestions ?? [])
    .map((entry) => {
      const prediction = entry.placePrediction;
      const fullText = sanitize(prediction?.text?.text);

      if (!prediction?.placeId || !fullText || dedupe.has(fullText)) {
        return null;
      }

      dedupe.add(fullText);
      return {
        placeId: prediction.placeId,
        primaryText: sanitize(prediction.structuredFormat?.mainText?.text) || fullText,
        secondaryText: sanitize(prediction.structuredFormat?.secondaryText?.text),
        fullText,
      };
    })
    .filter(Boolean)
    .slice(0, 5);
};

const resolveQuoteLocation = async ({ apiKey, placeId, fallback }) => {
  const cleanPlaceId = sanitize(placeId);
  if (!apiKey || !cleanPlaceId) {
    return null;
  }

  const response = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(cleanPlaceId)}`, {
    headers: {
      accept: 'application/json',
      'x-goog-api-key': apiKey,
      'x-goog-fieldmask': 'formattedAddress',
    },
  });

  if (!response.ok) {
    return null;
  }

  const payload = await response.json();
  return sanitize(payload.formattedAddress) || sanitize(fallback) || null;
};

const verifyTurnstile = async ({ secret, token, remoteIp }) => {
  const formData = new FormData();
  formData.set('secret', secret);
  formData.set('response', token);
  formData.set('idempotency_key', crypto.randomUUID());

  if (remoteIp) {
    formData.set('remoteip', remoteIp);
  }

  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: formData,
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    throw new Error(`Turnstile verification failed with status ${response.status}.`);
  }

  return response.json();
};

const buildEmailContent = (payload) => {
  const submittedAt = new Date().toISOString();
  if (payload.submissionType === SUBMISSION_TYPE.FEEDBACK) {
    return {
      // A fixed subject and a plain-text body: customer text cannot add mail
      // headers, recipients, attachments, HTML or executable content.
      subject: 'Website feedback',
      text: [
        `Name: ${payload.fullName}`,
        `Email: ${payload.email}`,
        `Submitted from: ${payload.submittedFrom}`,
        `Submitted at: ${submittedAt}`,
        '', 'Feedback:', payload.feedbackMessage,
      ].join('\n'),
    };
  }
  const subject = `New quote request: ${sanitize(payload.service)} - ${sanitize(payload.fullName)}`;
  const lines = [
    `Name: ${sanitize(payload.fullName)}`,
    `Email: ${sanitize(payload.email)}`,
    `Phone: ${sanitize(payload.phone) || 'Not provided'}`,
    `Business: ${sanitize(payload.businessName) || 'Not provided'}`,
    `Service: ${sanitize(payload.service)}`,
    `Project location: ${sanitize(payload.projectLocation)}`,
    `Preferred date: ${sanitize(payload.preferredDate) || 'Not provided'}`,
    `Reference notes: ${sanitize(payload.referenceNotes) || 'Not provided'}`,
    `Submitted from: ${sanitize(payload.submittedFrom) || 'Not provided'}`,
    `Submitted at: ${submittedAt}`,
    '',
    'Project details:',
    sanitize(payload.projectDetails),
  ];

  return {
    subject,
    text: lines.join('\n'),
  };
};

const sendContactEmail = async ({
  forwardEmailApiToken,
  forwardEmailFromEmail,
  quoteToEmail,
  payload,
}) => {
  const { subject, text } = buildEmailContent(payload);

  const authToken = btoa(`${forwardEmailApiToken}:`);
  const requestBody = new URLSearchParams();
  requestBody.set('from', forwardEmailFromEmail);
  requestBody.set('to', quoteToEmail);
  requestBody.set('subject', subject);
  requestBody.set('text', text);
  requestBody.set('replyTo', sanitize(payload.email));

  const response = await fetch('https://api.forwardemail.net/v1/emails', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${authToken}`,
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    },
    body: requestBody.toString(),
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    throw new Error(`Email send failed with status ${response.status}.`);
  }

  // Delivery is confirmed by its successful HTTP status, not by whether the
  // provider returns a JSON body (a successful empty body must not cause retry).
};

const sendQuoteWebhook = async ({
  officeAppQuoteWebhookUrl,
  officeAppQuoteWebhookSecret,
  cfAccessClientId,
  cfAccessClientSecret,
  payload,
}) => {
  const response = await fetch(officeAppQuoteWebhookUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${officeAppQuoteWebhookSecret}`,
      'Content-Type': 'application/json; charset=utf-8',
      'CF-Access-Client-Id': cfAccessClientId,
      'CF-Access-Client-Secret': cfAccessClientSecret,
    },
    body: JSON.stringify({
      fullName: payload.fullName,
      email: payload.email,
      phone: payload.phone,
      businessName: payload.businessName,
      service: payload.service,
      projectLocation: payload.projectLocation,
      preferredDate: payload.preferredDate,
      projectDetails: payload.projectDetails,
      referenceNotes: payload.referenceNotes,
      submittedFrom: payload.submittedFrom,
    }),
  });

  if (!response.ok) {
    throw new Error(`Webhook send failed with status ${response.status}.`);
  }

  return response.json();
};

const isWebhookConfigured = (env) =>
  Boolean(
    env.OFFICEAPP_QUOTE_WEBHOOK_URL &&
    env.OFFICEAPP_QUOTE_WEBHOOK_SECRET &&
    env.CF_ACCESS_CLIENT_ID &&
    env.CF_ACCESS_CLIENT_SECRET,
  );

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowedOrigins = getAllowedOrigins(env);
    const corsHeaders = buildCorsHeaders(origin, allowedOrigins);

    if (request.method === 'OPTIONS') {
      if (!isOriginAllowed(origin, allowedOrigins)) {
        return json({ success: false, message: 'Origin not allowed.' }, { status: 403, headers: corsHeaders });
      }
      return new Response(null, {
        status: 204,
        headers: corsHeaders,
      });
    }

    if (request.method !== 'POST') {
      if (request.method === 'GET') {
        const url = new URL(request.url);
        if (url.searchParams.get('action') === 'location-suggestions') {
          if (!isOriginAllowed(origin, allowedOrigins)) {
            return json(
              { configured: Boolean(env.GOOGLE_MAPS_API_KEY), suggestions: [] },
              { status: 403, headers: corsHeaders },
            );
          }

          return json(
            {
              configured: Boolean(env.GOOGLE_MAPS_API_KEY),
              suggestions: await getQuoteLocationSuggestions({
                apiKey: env.GOOGLE_MAPS_API_KEY,
                query: url.searchParams.get('q'),
              }),
            },
            { status: 200, headers: corsHeaders },
          );
        }

        if (url.searchParams.get('action') === 'location-resolve') {
          if (!isOriginAllowed(origin, allowedOrigins)) {
            return json(
              { configured: Boolean(env.GOOGLE_MAPS_API_KEY), formattedAddress: null },
              { status: 403, headers: corsHeaders },
            );
          }

          return json(
            {
              configured: Boolean(env.GOOGLE_MAPS_API_KEY),
              formattedAddress: await resolveQuoteLocation({
                apiKey: env.GOOGLE_MAPS_API_KEY,
                placeId: url.searchParams.get('placeId'),
                fallback: url.searchParams.get('fallback'),
              }),
            },
            { status: 200, headers: corsHeaders },
          );
        }
      }

      return json(
        { success: false, message: 'Method not allowed.' },
        { status: 405, headers: corsHeaders },
      );
    }

    if (!isOriginAllowed(origin, allowedOrigins)) {
      return json(
        { success: false, message: 'Origin not allowed.' },
        { status: 403, headers: corsHeaders },
      );
    }

    if (
      !env.TURNSTILE_SECRET_KEY ||
      !env.FORWARD_EMAIL_API_TOKEN ||
      !env.FORWARD_EMAIL_FROM_EMAIL ||
      !env.QUOTE_TO_EMAIL ||
      allowedOrigins.length === 0 ||
      typeof env.CONTACT_FORM_LIMITER?.limit !== 'function'
    ) {
      return json(
        { success: false, message: 'Server is not configured.' },
        { status: 500, headers: corsHeaders },
      );
    }

    // One shared server-side limiter covers both submissions, before body
    // parsing or any paid/remote API. A failed binding must never skip the limit.
    try {
      const rate = await env.CONTACT_FORM_LIMITER.limit({ key: `kestrel-contact:${getClientIp(request) || 'unknown'}` });
      if (rate?.success !== true) {
        return json({ success: false, message: 'Too many requests. Please try again in a minute.' },
          { status: 429, headers: { ...corsHeaders, 'Retry-After': '60' } });
      }
    } catch {
      console.error('Contact form rate limiter unavailable.');
      return json({ success: false, message: 'The contact form is temporarily unavailable.' },
        { status: 503, headers: corsHeaders });
    }

    let payload;
    try {
      payload = await parseContactRequest(request);
    } catch (error) {
      return json(
        { success: false, message: error instanceof ContactValidationError ? error.message : 'Invalid request payload.' },
        { status: error instanceof ContactValidationError ? error.status : 400, headers: corsHeaders },
      );
    }

    try {
      const turnstileResult = await verifyTurnstile({
        secret: env.TURNSTILE_SECRET_KEY,
        token: sanitize(payload.turnstileToken),
        remoteIp: getClientIp(request),
      });

      if (!verifyContactChallenge(turnstileResult, payload.submissionType, allowedOrigins, origin)) {
        return json(
          {
            success: false,
            message: 'Human verification failed. Please try again.',
          },
          { status: 400, headers: corsHeaders },
        );
      }

      // Derive the source from verified site identity; never forward an
      // attacker-controlled URL, search parameters or fragment to email/CRM.
      payload.submittedFrom = `https://${turnstileResult.hostname}/quote/`;

      await sendContactEmail({
        forwardEmailApiToken: env.FORWARD_EMAIL_API_TOKEN,
        forwardEmailFromEmail: env.FORWARD_EMAIL_FROM_EMAIL,
        quoteToEmail: env.QUOTE_TO_EMAIL,
        payload,
      });

      if (payload.submissionType === SUBMISSION_TYPE.QUOTE && isWebhookConfigured(env)) {
        try {
          await sendQuoteWebhook({
            officeAppQuoteWebhookUrl: env.OFFICEAPP_QUOTE_WEBHOOK_URL,
            officeAppQuoteWebhookSecret: env.OFFICEAPP_QUOTE_WEBHOOK_SECRET,
            cfAccessClientId: env.CF_ACCESS_CLIENT_ID,
            cfAccessClientSecret: env.CF_ACCESS_CLIENT_SECRET,
            payload,
          });
        } catch (error) {
          console.error(
            'Quote webhook delivery failed:',
            error instanceof Error ? error.message : 'unknown error',
          );
        }
      } else if (payload.submissionType === SUBMISSION_TYPE.QUOTE) {
        console.warn('Quote webhook delivery skipped: webhook is not configured.');
      }

      return json(
        { success: true },
        { status: 200, headers: corsHeaders },
      );
    } catch (error) {
      // Do not log customer content, secrets or arbitrary exception text.
      console.error('Contact form submission failed.');
      return json(
        {
          success: false,
          message: 'We could not send your request right now. Please try again shortly.',
        },
        { status: 502, headers: corsHeaders },
      );
    }
  },
};
