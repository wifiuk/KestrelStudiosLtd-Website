// One script load, independent explicit widgets for every contact form.
type TurnstileApi = {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  getResponse(widgetId: string): string;
  reset(widgetId: string): void;
};
const getApi = () => (window as Window & { turnstile?: TurnstileApi }).turnstile;
const scriptId = 'contact-turnstile-api';
const callbackName = 'kestrelContactTurnstileLoad';
let apiLoaded = false;

function renderWidgets() {
  const turnstile = getApi();
  if (!turnstile) return;
  document.querySelectorAll<HTMLElement>('[data-contact-turnstile]').forEach((container) => {
    if (container.dataset.widgetId || container.dataset.rendering) return;
    const form = container.closest<HTMLFormElement>('form');
    const sitekey = form?.dataset.turnstileSiteKey;
    if (!form || !sitekey || !form.dataset.quoteEndpoint || !container.dataset.action) return;
    container.dataset.rendering = 'true';
    try {
      container.dataset.widgetId = turnstile.render(container, {
        sitekey,
        action: container.dataset.action,
        theme: 'dark',
        size: container.dataset.size === 'compact' ? 'compact' : 'flexible',
        'response-field': false,
      });
    } catch {
      showWidgetUnavailable(container);
    } finally {
      delete container.dataset.rendering;
    }
  });
}

function showWidgetUnavailable(container: HTMLElement) {
  const status = container.parentElement?.querySelector<HTMLElement>('[data-turnstile-status]');
  if (status) status.textContent = 'Human verification is temporarily unavailable. Please reload and try again.';
}

export function initContactTurnstile() {
  if (apiLoaded) {
    renderWidgets();
    return;
  }
  if (document.getElementById(scriptId)) return;
  if (!document.querySelector('form[data-turnstile-site-key]:not([data-turnstile-site-key=""]) [data-contact-turnstile]')) return;
  // Cloudflare's async API cannot use turnstile.ready(). Register the
  // documented explicit onload callback before inserting the script.
  (window as Window & { kestrelContactTurnstileLoad?: () => void }).kestrelContactTurnstileLoad = () => {
    apiLoaded = true;
    renderWidgets();
  };
  const script = document.createElement('script');
  script.id = scriptId;
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=' + callbackName;
  script.async = true;
  script.addEventListener('error', () => document.querySelectorAll<HTMLElement>('[data-contact-turnstile]').forEach(showWidgetUnavailable), { once: true });
  document.head.append(script);
}

function getWidgetId(form: HTMLFormElement) {
  return form.querySelector<HTMLElement>('[data-contact-turnstile]')?.dataset.widgetId;
}

export function getContactToken(form: HTMLFormElement) {
  const widgetId = getWidgetId(form);
  try { return widgetId ? getApi()?.getResponse(widgetId) || '' : ''; }
  catch { return ''; }
}

export function resetContactChallenge(form: HTMLFormElement) {
  const widgetId = getWidgetId(form);
  try { if (widgetId) getApi()?.reset(widgetId); }
  catch { /* A failed reset does not permit sending without a valid token. */ }
}
