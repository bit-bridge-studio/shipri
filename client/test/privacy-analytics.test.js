import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ANALYTICS_PROVIDER,
  buildSanitizedAnalyticsUrl,
  initPrivacyAnalytics,
  parseAnalyticsEnv,
  sanitizeAnalyticsPath,
} from '../src/analytics/privacy-analytics.js';

function createMockDocument({ title = 'Shipri' } = {}) {
  const scripts = [];

  const head = {
    children: scripts,
    appendChild(node) {
      scripts.push(node);
      return node;
    },
    querySelector(selector) {
      const match = /^script\[data-shipri-analytics="([^"]+)"\]$/.exec(selector);
      if (!match) {
        return null;
      }
      return (
        scripts.find(
          (node) => node.getAttribute('data-shipri-analytics') === match[1],
        ) ?? null
      );
    },
  };

  return {
    title,
    head,
    createElement(tagName) {
      const attributes = new Map();
      const listeners = new Map();
      return {
        tagName: String(tagName).toUpperCase(),
        defer: false,
        src: '',
        setAttribute(name, value) {
          attributes.set(String(name), String(value));
        },
        getAttribute(name) {
          return attributes.get(String(name)) ?? null;
        },
        addEventListener(eventName, handler) {
          const list = listeners.get(eventName) ?? [];
          list.push(handler);
          listeners.set(eventName, list);
        },
        trigger(eventName) {
          const list = listeners.get(eventName) ?? [];
          for (const handler of list) {
            handler();
          }
        },
      };
    },
  };
}

describe('Optional cookieless privacy-first analytics (#162)', () => {
  it('defaults to disabled with zero script tags or DOM mutations', () => {
    expect(DEFAULT_ANALYTICS_PROVIDER).toBe('none');
    expect(parseAnalyticsEnv({})).toEqual({
      enabled: false,
      provider: 'none',
    });

    const docDefault = createMockDocument();
    const winDefault = {
      location: { origin: 'https://shipri.us', pathname: '/' },
    };
    const resDefault = initPrivacyAnalytics({
      env: {},
      windowObj: winDefault,
      documentObj: docDefault,
    });
    expect(resDefault.enabled).toBe(false);
    expect(resDefault.provider).toBe('none');
    expect(resDefault.trackPageView('/K7M9P')).toBe(false);
    expect(docDefault.head.children).toHaveLength(0);

    const docNone = createMockDocument();
    const resNone = initPrivacyAnalytics({
      env: {
        VITE_ANALYTICS_PROVIDER: 'none',
        VITE_UMAMI_SCRIPT_URL: 'https://stats.shipri.us/script.js',
        VITE_UMAMI_WEBSITE_ID: '123e4567-e89b-12d3-a456-426614174000',
      },
      windowObj: { location: { origin: 'https://shipri.us', pathname: '/' } },
      documentObj: docNone,
    });
    expect(resNone.enabled).toBe(false);
    expect(docNone.head.children).toHaveLength(0);
  });

  it('rejects GA4/unknown providers, unsafe URLs, invalid IDs, and non-manual Plausible scripts', () => {
    const rejectedConfigs = [
      { VITE_ANALYTICS_PROVIDER: 'ga4', VITE_UMAMI_SCRIPT_URL: 'https://www.googletagmanager.com/gtag/js' },
      { VITE_ANALYTICS_PROVIDER: 'google' },
      { VITE_ANALYTICS_PROVIDER: 'gtag' },
      {
        VITE_ANALYTICS_PROVIDER: 'umami',
        VITE_UMAMI_SCRIPT_URL: 'javascript:alert(1)',
        VITE_UMAMI_WEBSITE_ID: '123e4567-e89b-12d3-a456-426614174000',
      },
      {
        VITE_ANALYTICS_PROVIDER: 'umami',
        VITE_UMAMI_SCRIPT_URL: 'http://stats.shipri.us/script.js',
        VITE_UMAMI_WEBSITE_ID: '123e4567-e89b-12d3-a456-426614174000',
      },
      {
        VITE_ANALYTICS_PROVIDER: 'umami',
        VITE_UMAMI_SCRIPT_URL: 'https://user:pass@stats.shipri.us/script.js',
        VITE_UMAMI_WEBSITE_ID: '123e4567-e89b-12d3-a456-426614174000',
      },
      {
        VITE_ANALYTICS_PROVIDER: 'umami',
        VITE_UMAMI_SCRIPT_URL: 'https://stats.shipri.us/script.js',
        VITE_UMAMI_WEBSITE_ID: 'not-a-uuid',
      },
      {
        VITE_ANALYTICS_PROVIDER: 'plausible',
        VITE_PLAUSIBLE_SCRIPT_URL: 'https://plausible.io/js/script.js',
        VITE_PLAUSIBLE_DOMAIN: 'shipri.us',
      },
      {
        VITE_ANALYTICS_PROVIDER: 'plausible',
        VITE_PLAUSIBLE_SCRIPT_URL: 'https://plausible.io/js/script.manual.js',
        VITE_PLAUSIBLE_DOMAIN: 'https://shipri.us/bad',
      },
    ];

    for (const env of rejectedConfigs) {
      expect(parseAnalyticsEnv(env)).toEqual({
        enabled: false,
        provider: 'none',
      });
    }

    const localUmami = parseAnalyticsEnv({
      VITE_ANALYTICS_PROVIDER: 'umami',
      VITE_UMAMI_SCRIPT_URL: 'http://localhost:3000/script.js',
      VITE_UMAMI_WEBSITE_ID: '123e4567-e89b-12d3-a456-426614174000',
    });
    expect(localUmami.enabled).toBe(true);
    expect(localUmami.provider).toBe('umami');
  });

  it('sanitizes room codes, hashes, and query parameters from analytics paths and URLs', () => {
    expect(sanitizeAnalyticsPath('/K7M9P')).toBe('/room');
    expect(sanitizeAnalyticsPath('/K7M9P#key=secret-material')).toBe('/room');
    expect(sanitizeAnalyticsPath('/K7M9P?token=leak')).toBe('/room');
    expect(sanitizeAnalyticsPath('https://shipri.us/K7M9P?a=1#key=abc')).toBe('/room');
    expect(sanitizeAnalyticsPath('/room/K7M9P')).toBe('/room');
    expect(sanitizeAnalyticsPath('/room')).toBe('/room');

    expect(sanitizeAnalyticsPath('/')).toBe('/');
    expect(sanitizeAnalyticsPath('/READY')).toBe('/');
    expect(sanitizeAnalyticsPath('/unknown/path?x=1#y')).toBe('/');
    expect(sanitizeAnalyticsPath('')).toBe('/');

    expect(
      buildSanitizedAnalyticsUrl({
        pathname: '/K7M9P?token=leak#key=secret',
        locationObj: {
          origin: 'https://shipri.us',
          pathname: '/K7M9P',
          search: '?token=leak',
          hash: '#key=secret',
        },
      }),
    ).toBe('https://shipri.us/room');
  });

  it('configures Umami with auto-track disabled, queues pre-load views, redacts /<CODE>, and deduplicates', () => {
    const doc = createMockDocument({ title: 'Shipri - E2EE File Transfer' });
    const win = {
      location: {
        origin: 'https://shipri.us',
        pathname: '/K7M9P',
        hash: '#key=supersecret',
        search: '?foo=bar',
      },
    };
    const trackSpy = vi.fn();

    const adapter = initPrivacyAnalytics({
      env: {
        VITE_ANALYTICS_PROVIDER: 'umami',
        VITE_UMAMI_SCRIPT_URL: 'https://stats.shipri.us/script.js',
        VITE_UMAMI_WEBSITE_ID: '123e4567-e89b-12d3-a456-426614174000',
      },
      windowObj: win,
      documentObj: doc,
    });

    expect(adapter.enabled).toBe(true);
    expect(adapter.provider).toBe('umami');
    expect(doc.head.children).toHaveLength(1);

    const script = doc.head.children[0];
    expect(script.defer).toBe(true);
    expect(script.src).toBe('https://stats.shipri.us/script.js');
    expect(script.getAttribute('data-website-id')).toBe(
      '123e4567-e89b-12d3-a456-426614174000',
    );
    expect(script.getAttribute('data-auto-track')).toBe('false');
    expect(script.getAttribute('data-shipri-analytics')).toBe('umami');

    // Repeating /room before load is deduplicated
    expect(adapter.trackPageView('/K7M9P')).toBe(false);
    expect(adapter.trackPageView('/Z8N2Q')).toBe(false);

    // Simulate script load flushing queued view
    win.umami = { track: trackSpy };
    script.trigger('load');

    expect(trackSpy).toHaveBeenCalledTimes(1);
    const updater = trackSpy.mock.calls[0][0];
    expect(typeof updater).toBe('function');
    expect(
      updater({ hostname: 'shipri.us', referrer: 'https://shipri.us/K7M9P' }),
    ).toEqual({
      hostname: 'shipri.us',
      url: '/room',
      title: 'Shipri Room',
      referrer: '',
    });

    // Transition back to home fires exactly once
    expect(adapter.trackPageView('/')).toBe(true);
    expect(adapter.trackPageView('/')).toBe(false);
    expect(trackSpy).toHaveBeenCalledTimes(2);
    const homeUpdater = trackSpy.mock.calls[1][0];
    expect(homeUpdater({ hostname: 'shipri.us' })).toEqual({
      hostname: 'shipri.us',
      url: '/',
      title: 'Shipri - E2EE File Transfer',
    });

    // Re-init must not inject duplicate script tags
    const secondInit = initPrivacyAnalytics({
      env: {
        VITE_ANALYTICS_PROVIDER: 'umami',
        VITE_UMAMI_SCRIPT_URL: 'https://stats.shipri.us/script.js',
        VITE_UMAMI_WEBSITE_ID: '123e4567-e89b-12d3-a456-426614174000',
      },
      windowObj: win,
      documentObj: doc,
    });
    expect(secondInit.enabled).toBe(true);
    expect(doc.head.children).toHaveLength(1);
  });

  it('configures Plausible manual script, queues views before load, and sanitizes URLs', () => {
    const doc = createMockDocument();
    const win = {
      location: {
        origin: 'https://shipri.us',
        pathname: '/K7M9P',
        search: '?foo=1',
        hash: '#key=secret',
      },
    };

    const adapter = initPrivacyAnalytics({
      env: {
        VITE_ANALYTICS_PROVIDER: 'plausible',
        VITE_PLAUSIBLE_SCRIPT_URL: 'https://plausible.io/js/script.manual.js',
        VITE_PLAUSIBLE_DOMAIN: 'shipri.us',
      },
      windowObj: win,
      documentObj: doc,
    });

    expect(adapter.enabled).toBe(true);
    expect(adapter.provider).toBe('plausible');
    expect(typeof win.plausible).toBe('function');
    expect(doc.head.children).toHaveLength(1);

    const script = doc.head.children[0];
    expect(script.defer).toBe(true);
    expect(script.src).toBe('https://plausible.io/js/script.manual.js');
    expect(script.getAttribute('data-domain')).toBe('shipri.us');
    expect(script.getAttribute('data-shipri-analytics')).toBe('plausible');

    expect(win.plausible.q).toHaveLength(1);
    expect(Array.from(win.plausible.q[0])).toEqual([
      'pageview',
      { u: 'https://shipri.us/room' },
    ]);

    expect(adapter.trackPageView('/room')).toBe(false);
    expect(adapter.trackPageView('/')).toBe(true);
    expect(win.plausible.q).toHaveLength(2);
    expect(Array.from(win.plausible.q[1])).toEqual([
      'pageview',
      { u: 'https://shipri.us/' },
    ]);
  });
});
