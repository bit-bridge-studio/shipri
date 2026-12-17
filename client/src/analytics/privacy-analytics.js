export const DEFAULT_ANALYTICS_PROVIDER = 'none';

const CANONICAL_ROOM_ID_PATTERN = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/;
const RESERVED_ROOM_IDS = new Set(['READY']);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOSTNAME_PATTERN =
  /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/i;
const PLAUSIBLE_MANUAL_PATH_PATTERN = /(?:^|[./_-])manual(?:\.|$)/i;
const CONTROL_OR_SPACE_PATTERN = /[\s\u0000-\u001f\u007f]/;
const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function validateScriptUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (trimmed === '' || CONTROL_OR_SPACE_PATTERN.test(trimmed)) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    return null;
  }

  if (parsed.protocol === 'https:') {
    return parsed;
  }

  if (
    parsed.protocol === 'http:' &&
    LOCALHOST_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return parsed;
  }

  return null;
}

/**
 * Redacts ephemeral room codes, URL fragments, and query parameters so analytics
 * can only observe '/' or '/room'.
 * @param {string | undefined | null} input
 * @returns {'/' | '/room'}
 */
export function sanitizeAnalyticsPath(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    return '/';
  }

  const trimmed = input.trim();
  let pathname;
  try {
    pathname = new URL(trimmed, 'https://shipri.invalid').pathname;
  } catch {
    pathname = trimmed.split('#')[0].split('?')[0];
  }

  const segments = pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    return '/';
  }

  const first = segments[0];
  if (first === 'room') {
    return '/room';
  }

  if (
    segments.length === 1 &&
    CANONICAL_ROOM_ID_PATTERN.test(first) &&
    !RESERVED_ROOM_IDS.has(first)
  ) {
    return '/room';
  }

  return '/';
}

/**
 * Builds a sanitized URL string preserving only an HTTP(S) origin and the
 * redacted analytics path ('/' or '/room').
 * @param {{ pathname?: string, locationObj?: { origin?: string, pathname?: string } }} [params]
 * @returns {string}
 */
export function buildSanitizedAnalyticsUrl({ pathname, locationObj } = {}) {
  const safePath = sanitizeAnalyticsPath(
    pathname ?? locationObj?.pathname ?? '/',
  );
  const rawOrigin = locationObj?.origin;
  if (typeof rawOrigin !== 'string' || rawOrigin === '' || rawOrigin === 'null') {
    return safePath;
  }

  try {
    const parsedOrigin = new URL(rawOrigin);
    if (
      parsedOrigin.protocol === 'https:' ||
      parsedOrigin.protocol === 'http:'
    ) {
      return `${parsedOrigin.origin}${safePath}`;
    }
  } catch {
    return safePath;
  }

  return safePath;
}

/**
 * Parses and fail-closed validates opt-in cookieless analytics configuration.
 * Intentionally excludes Google Analytics / cookie-based trackers.
 * @param {Record<string, unknown>} [env]
 */
export function parseAnalyticsEnv(env = {}) {
  const source = env && typeof env === 'object' ? env : {};
  const rawProvider = String(
    source.VITE_ANALYTICS_PROVIDER ?? DEFAULT_ANALYTICS_PROVIDER,
  )
    .trim()
    .toLowerCase();

  if (rawProvider === 'umami') {
    const parsedUrl = validateScriptUrl(source.VITE_UMAMI_SCRIPT_URL);
    const websiteId =
      typeof source.VITE_UMAMI_WEBSITE_ID === 'string'
        ? source.VITE_UMAMI_WEBSITE_ID.trim()
        : '';
    if (!parsedUrl || !UUID_PATTERN.test(websiteId)) {
      return { enabled: false, provider: DEFAULT_ANALYTICS_PROVIDER };
    }
    return {
      enabled: true,
      provider: 'umami',
      scriptUrl: parsedUrl.toString(),
      websiteId,
    };
  }

  if (rawProvider === 'plausible') {
    const parsedUrl = validateScriptUrl(source.VITE_PLAUSIBLE_SCRIPT_URL);
    const domain =
      typeof source.VITE_PLAUSIBLE_DOMAIN === 'string'
        ? source.VITE_PLAUSIBLE_DOMAIN.trim().toLowerCase()
        : '';
    if (
      !parsedUrl ||
      !PLAUSIBLE_MANUAL_PATH_PATTERN.test(parsedUrl.pathname) ||
      !HOSTNAME_PATTERN.test(domain)
    ) {
      return { enabled: false, provider: DEFAULT_ANALYTICS_PROVIDER };
    }
    return {
      enabled: true,
      provider: 'plausible',
      scriptUrl: parsedUrl.toString(),
      domain,
    };
  }

  return { enabled: false, provider: DEFAULT_ANALYTICS_PROVIDER };
}

/**
 * Initializes opt-in cookieless analytics (default disabled) with automatic
 * room-code, hash, and query redaction.
 */
export function initPrivacyAnalytics({
  env = {},
  windowObj = globalThis.window,
  documentObj = globalThis.document,
  locationObj = windowObj?.location,
} = {}) {
  const config = parseAnalyticsEnv(env);
  if (!config.enabled || !documentObj?.head) {
    return {
      enabled: false,
      provider: DEFAULT_ANALYTICS_PROVIDER,
      trackPageView: () => false,
    };
  }

  let lastTrackedPath = null;
  let pendingPath = null;

  function resolveSafeTitle(safePath) {
    return safePath === '/room'
      ? 'Shipri Room'
      : documentObj?.title || 'Shipri';
  }

  function dispatchUmami(safePath) {
    const tracker = windowObj?.umami;
    if (typeof tracker?.track !== 'function') {
      pendingPath = safePath;
      return;
    }
    pendingPath = null;
    tracker.track((props) => ({
      ...(props && typeof props === 'object' ? props : {}),
      url: safePath,
      title: resolveSafeTitle(safePath),
      ...(safePath === '/room' ? { referrer: '' } : {}),
    }));
  }

  function ensurePlausibleStub() {
    if (!windowObj) {
      return null;
    }
    if (typeof windowObj.plausible !== 'function') {
      windowObj.plausible = function plausibleQueueStub() {
        windowObj.plausible.q = windowObj.plausible.q || [];
        windowObj.plausible.q.push(arguments);
      };
    }
    return windowObj.plausible;
  }

  function ensureScriptInjected() {
    const selector = `script[data-shipri-analytics="${config.provider}"]`;
    const existing =
      typeof documentObj.head.querySelector === 'function'
        ? documentObj.head.querySelector(selector)
        : null;
    if (existing) {
      return existing;
    }

    const script = documentObj.createElement('script');
    script.defer = true;
    script.src = config.scriptUrl;
    script.setAttribute('data-shipri-analytics', config.provider);

    if (config.provider === 'umami') {
      script.setAttribute('data-website-id', config.websiteId);
      script.setAttribute('data-auto-track', 'false');
    } else if (config.provider === 'plausible') {
      script.setAttribute('data-domain', config.domain);
    }

    documentObj.head.appendChild(script);
    return script;
  }

  if (config.provider === 'umami') {
    const script = ensureScriptInjected();
    if (typeof script?.addEventListener === 'function') {
      script.addEventListener('load', () => {
        if (pendingPath !== null && typeof windowObj?.umami?.track === 'function') {
          dispatchUmami(pendingPath);
        }
      });
    }
  } else if (config.provider === 'plausible') {
    ensurePlausibleStub();
    ensureScriptInjected();
  }

  function trackPageView(pathnameOverride) {
    const safePath = sanitizeAnalyticsPath(
      pathnameOverride ?? locationObj?.pathname ?? '/',
    );
    if (safePath === lastTrackedPath) {
      return false;
    }
    lastTrackedPath = safePath;

    if (config.provider === 'umami') {
      dispatchUmami(safePath);
      return true;
    }

    if (config.provider === 'plausible') {
      const plausibleFn = ensurePlausibleStub();
      if (typeof plausibleFn === 'function') {
        plausibleFn('pageview', {
          u: buildSanitizedAnalyticsUrl({ pathname: safePath, locationObj }),
        });
      }
      return true;
    }

    return false;
  }

  trackPageView(locationObj?.pathname ?? '/');

  return {
    enabled: true,
    provider: config.provider,
    trackPageView,
  };
}
