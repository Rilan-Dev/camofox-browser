// Per-tab bounded diagnostics capture (#130).
//
// A bounded ring of REDACTED per-tab events for the managed (hosted) browser:
// console messages, page errors, and network request/response/requestfailed
// with method/status/statusText/resourceType/timing and correlation IDs.
//
// Hard redaction rules (the whole point of this module):
//   - NO headers of ANY kind are recorded (authorization headers can never
//     leak because they are never read).
//   - NO bodies, post data, or cookies are recorded.
//   - URLs keep scheme + host + path only: query strings and fragments are
//     replaced with '(redacted)' markers; userinfo is stripped.
//   - Console messages and exception stacks are scrubbed: bearer tokens,
//     long credential-shaped runs, and sensitive key=value pairs are
//     replaced before anything is stored.
//   - Every ring is bounded (count + per-field length) and expires events
//     past the retention window.
//
// The capture is per-tab and IDLE by default — no retroactive events exist
// before an explicit start.

export const CAPTURE_STATE = {
  IDLE: 'idle',
  ACTIVE: 'active',
  STOPPED: 'stopped',
};

export const CAPTURE_KINDS = ['console', 'pageerror', 'request', 'response', 'requestfailed'];

// Bounds (events per ring / text lengths / retention).
export const CAPTURE_LIMITS = {
  maxConsoleEvents: 150,
  maxPageErrorEvents: 60,
  maxNetworkEvents: 300,
  maxTextChars: 400,
  maxStackChars: 600,
  maxUrlChars: 500,
  retentionMs: 30 * 60_000,
};

// Redaction patterns — conservative by design: better an over-redacted
// diagnostic than a leaked credential.
const BEARER_LIKE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}/gi;
const LONG_TOKEN_RUN = /(?:^|[\s"'&;=])([A-Za-z0-9_-]{40,})(?=[\s"'&;=]|$)/g;
const SENSITIVE_ASSIGNMENT = /\b(token|key|api[_-]?key|secret|password|passwd|pwd|credential|authorization|auth|session[_-]?id|signature|client[_-]?secret|access[_-]?token|refresh[_-]?token|code)\b\s*[=:]\s*([^\s&"'>]{4,})/gi;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

// Strip opaque payloads and embedded URL credentials before text reaches a ring.
function normalizeDiagnosticUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '[REDACTED URL]';
    return url.protocol + '//' + (url.username || url.password ? '[REDACTED]@' : '') +
      url.host + url.pathname + (url.search ? '?[REDACTED]' : '') +
      (url.hash ? '#[REDACTED]' : '');
  } catch { return null; }
}

function clampText(value, maxChars, redactEmbeddedUrls = true) {
  if (value == null) return null;
  let text = String(value).replace(CONTROL_CHARS, ' ');
  if (redactEmbeddedUrls) {
    text = text.replace(/(?:https?:\/\/|blob:|data:)[^\s<>"']+/gi,
      (url) => normalizeDiagnosticUrl(url) ?? '[REDACTED URL]');
  }
  text = text
    .replace(BEARER_LIKE, (m) => m.slice(0, m.indexOf(' ')) + ' [REDACTED]')
    .replace(/\b(token|key|api[_-]?key|secret|password|passwd|pwd|credential|authorization|auth|session[_-]?id|signature|client[_-]?secret|access[_-]?token|refresh[_-]?token|code|cookie)\b["']?\s*[=:]\s*(?:"[^"]*"|'[^']*')/gi, '$1=[REDACTED]')
    .replace(SENSITIVE_ASSIGNMENT, (m) => m.replace(/([:=]\s*)([^\s&"'>]+)$/, '$1[REDACTED]'))
    .replace(LONG_TOKEN_RUN, (m) => m.replace(/([A-Za-z0-9_-]{40,})$/, '[REDACTED]'));
  if (text.length > maxChars) text = text.slice(0, maxChars) + '…[truncated]';
  return text;
}

/// Only HTTP(S) URLs expose scheme, host and path. Never retain data or blob payloads.
export function sanitizeUrlForCapture(rawUrl) {
  if (rawUrl == null) return null;
  const value = String(rawUrl);
  const normalized = normalizeDiagnosticUrl(value);
  return clampText(normalized ?? value, CAPTURE_LIMITS.maxUrlChars, normalized === null);
}

export function scrubConsoleMessage(text) {
  return clampText(text, CAPTURE_LIMITS.maxTextChars);
}

export function scrubStack(stack) {
  if (stack == null) return null;
  return clampText(String(stack), CAPTURE_LIMITS.maxStackChars);
}

function pushBounded(ring, event, max) {
  ring.push(event);
  if (ring.length > max) ring.splice(0, ring.length - max);
}

function expireOld(rings, now = Date.now()) {
  const cutoff = now - CAPTURE_LIMITS.retentionMs;
  for (const ring of Object.values(rings)) {
    while (ring.length > 0 && ring[0].at < cutoff) ring.shift();
  }
}

/// Create the per-tab capture. `page` is a Playwright Page-like emitter:
/// only `.on(type, handler)` and `.removeListener`/`.off` are used. The
/// capture starts IDLE — nothing is captured until start() is called
/// explicitly (no retroactive claims when disabled).
export function createTabCapture(page) {
  const rings = { console: [], pageerror: [], request: [], response: [], requestfailed: [] };
  let requestIndex = new WeakMap(); // weak keys: no strong unbounded request map
  let state = CAPTURE_STATE.IDLE;
  let correlationSeq = 0;
  const handlers = [];

  const on = (type, handler) => {
    page.on(type, handler);
    handlers.push([type, handler]);
  };

  const correlate = (request, at, observedStart = false) => {
    let record = requestIndex.get(request);
    if (record) return record;
    correlationSeq += 1;
    record = {
      correlationId: 'req-' + correlationSeq,
      method: request.method ? String(request.method()) : null,
      url: sanitizeUrlForCapture(request.url ? request.url() : null),
      resourceType: request.resourceType ? String(request.resourceType()) : null,
      startMs: observedStart ? at : null,
    };
    requestIndex.set(request, record);
    return record;
  };

  const wire = () => {
    on('console', (message) => {
      const at = Date.now();
      pushBounded(rings.console, {
        kind: 'console',
        level: message.type ? String(message.type()) : null,
        text: scrubConsoleMessage(message.text ? message.text() : ''),
        at,
      }, CAPTURE_LIMITS.maxConsoleEvents);
    });
    on('pageerror', (error) => {
      const at = Date.now();
      pushBounded(rings.pageerror, {
        kind: 'pageerror',
        message: scrubConsoleMessage(error && error.message),
        stack: scrubStack(error && error.stack),
        at,
      }, CAPTURE_LIMITS.maxPageErrorEvents);
    });
    on('request', (request) => {
      const at = Date.now();
      const record = correlate(request, at, true);
      pushBounded(rings.request, {
        kind: 'request',
        correlationId: record.correlationId,
        method: record.method,
        url: record.url,
        resourceType: record.resourceType,
        at,
      }, CAPTURE_LIMITS.maxNetworkEvents);
    });
    on('requestfailed', (request) => {
      const at = Date.now();
      const record = correlate(request, at);
      const failure = request.failure && request.failure() ? clampText(request.failure().errorText, 120) : null;
      pushBounded(rings.requestfailed, {
        kind: 'requestfailed',
        correlationId: record.correlationId,
        method: record.method,
        url: record.url,
        resourceType: record.resourceType,
        failure,
        durationMs: Number.isFinite(record.startMs) && at - record.startMs <= CAPTURE_LIMITS.retentionMs ? Math.max(0, at - record.startMs) : null,
        at,
      }, CAPTURE_LIMITS.maxNetworkEvents);
    });
    on('response', (response) => {
      const at = Date.now();
      const request = response.request ? response.request() : null;
      const record = request ? correlate(request, at) : null;
      pushBounded(rings.response, {
        kind: 'response',
        correlationId: record ? record.correlationId : null,
        method: record ? record.method : null,
        url: sanitizeUrlForCapture(response.url ? response.url() : null),
        status: typeof response.status === 'function' ? response.status() : null,
        statusText: clampText(response.statusText ? response.statusText() : null, 80),
        resourceType: record ? record.resourceType : null,
        durationMs: record && Number.isFinite(record.startMs) ? Math.max(0, at - record.startMs) : null,
        at,
      }, CAPTURE_LIMITS.maxNetworkEvents);
    });
  };

  const unwire = () => {
    for (const [type, handler] of handlers.splice(0)) {
      try { page.off ? page.off(type, handler) : page.removeListener(type, handler); } catch { /* page closed */ }
    }
  };

  return {
    get state() { return state; },
    start() {
      if (state === CAPTURE_STATE.ACTIVE) return { ok: true, state, note: 'already active' };
      wire();
      state = CAPTURE_STATE.ACTIVE;
      return { ok: true, state };
    },
    stop() {
      if (state !== CAPTURE_STATE.ACTIVE) return { ok: true, state, note: 'not active' };
      unwire();
      requestIndex = new WeakMap();
      state = CAPTURE_STATE.STOPPED;
      return { ok: true, state };
    },
    clear() {
      for (const ring of Object.values(rings)) ring.length = 0;
      requestIndex = new WeakMap();
      return { ok: true, state };
    },
    /// Read the bounded rings, filtered by kinds and optionally since epoch ms.
    /// Always expires stale entries first. Redaction happened at capture
    /// time; the read adds nothing.
    snapshot({ kinds, since } = {}) {
      expireOld(rings);
      const wanted = new Set(
        (Array.isArray(kinds) ? kinds : CAPTURE_KINDS).filter((k) => CAPTURE_KINDS.includes(k)),
      );
      const events = [];
      for (const kind of ['request', 'response', 'requestfailed', 'console', 'pageerror']) {
        if (!wanted.has(kind)) continue;
        for (const event of rings[kind]) {
          if (typeof since === 'number' && event.at < since) continue;
          events.push(event);
        }
      }
      events.sort((a, b) => a.at - b.at);
      return {
        state,
        counts: {
          console: rings.console.length,
          pageerror: rings.pageerror.length,
          request: rings.request.length,
          response: rings.response.length,
          requestfailed: rings.requestfailed.length,
        },
        events,
      };
    },
  };
}
