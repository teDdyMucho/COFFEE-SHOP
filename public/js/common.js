// Shared browser helpers. All DOM content is created with textContent /
// createElement — never innerHTML — so data from the API or the chatbot can
// not inject markup.

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'NETWORK_ERROR', fields = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

/**
 * Calls the JSON API and returns `data` from the standard envelope.
 * Throws ApiError for HTTP errors and for network failures.
 */
export async function api(path, { method = 'GET', body, headers = {}, signal } = {}) {
  const init = { method, headers: { Accept: 'application/json', ...headers }, signal, credentials: 'same-origin' };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new ApiError('We could not reach the server. Please check your connection and try again.');
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    /* handled below */
  }
  if (!response.ok || !payload || payload.success !== true) {
    const error = (payload && payload.error) || {};
    throw new ApiError((payload && payload.message) || 'Something went wrong. Please try again.', {
      status: response.status,
      code: error.code || 'UNKNOWN_ERROR',
      fields: error.fields || null,
    });
  }
  return { data: payload.data, message: payload.message, status: response.status };
}

/** Small element factory: el('p', { class: 'x', text: 'hi' }, [child, …]). */
export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

/** Renders any <i data-lucide="…"> placeholders that were added to the page. */
export function refreshIcons() {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons({ attrs: { 'aria-hidden': 'true', focusable: 'false' } });
  }
}

export function icon(name) {
  return el('i', { 'data-lucide': name, 'aria-hidden': 'true' });
}

/** "14:30" → "2:30 PM" */
export function formatTime(value) {
  const [hours, minutes] = String(value).split(':').map(Number);
  const suffix = hours >= 12 ? 'PM' : 'AM';
  return `${hours % 12 === 0 ? 12 : hours % 12}:${String(minutes).padStart(2, '0')} ${suffix}`;
}

/** "2026-12-25" → "Friday, December 25, 2026" (calendar date, no timezone shift). */
export function formatDate(value) {
  const [year, month, day] = String(value).split('-').map(Number);
  return new Intl.DateTimeFormat('en-PH', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/** Today's date (YYYY-MM-DD) in the given IANA timezone. */
export function todayIn(timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date())
    .reduce((acc, part) => ({ ...acc, [part.type]: part.value }), {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Shows or clears the error message of one form field. */
export function setFieldError(input, message) {
  if (!input) return;
  const errorNode = document.getElementById(`${input.id}-error`);
  if (message) {
    input.setAttribute('aria-invalid', 'true');
    if (errorNode) errorNode.textContent = message;
  } else {
    input.removeAttribute('aria-invalid');
    if (errorNode) errorNode.textContent = '';
  }
}

/** Puts a submit button into / out of its loading state. */
export function setBusy(button, busy) {
  button.disabled = busy;
  button.setAttribute('aria-busy', busy ? 'true' : 'false');
  const spinner = button.querySelector('.spinner');
  if (spinner) spinner.hidden = !busy;
}

export function statusPill(status, label) {
  return el('span', { class: `status-pill status-${status}`, text: label });
}

export function uuid() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  const bytes = window.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

let businessInfoPromise = null;

/** Business information, fetched once per page load. */
export function getBusinessInfo() {
  if (!businessInfoPromise) {
    businessInfoPromise = api('/api/business-info').then((result) => result.data);
    businessInfoPromise.catch(() => {
      businessInfoPromise = null;
    });
  }
  return businessInfoPromise;
}
