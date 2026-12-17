import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SITE_DESCRIPTION,
  DEFAULT_SITE_NAME,
  buildLlmsTxt,
  buildRobotsTxt,
  buildSeoHeadTags,
  buildSitemapXml,
  buildStructuredData,
  buildWebManifest,
  parseSeoEnv,
  serializeJsonLd,
} from '../src/seo/seo-config.js';
import { createShipriSeoPlugin } from '../src/seo/vite-seo-plugin.js';
import RoomBoardApp from '../src/ui/RoomBoardApp.jsx';
import { createInitialRoomBoardUiState } from '../src/ui/room-board-controller.js';

describe('Fork-friendly env-driven SEO & GEO discovery (#161)', () => {
  it('defaults to safe non-indexing settings and rejects malformed URLs or verification tokens', () => {
    const defaults = parseSeoEnv({});
    expect(defaults).toEqual({
      siteUrl: '',
      siteName: DEFAULT_SITE_NAME,
      siteDescription: DEFAULT_SITE_DESCRIPTION,
      allowIndexing: false,
      robotsContent: 'noindex, nofollow',
      googleSiteVerification: '',
      bingSiteVerification: '',
      ogImageUrl: '',
    });

    const unsafe = parseSeoEnv({
      VITE_SITE_URL: 'javascript:alert(1)',
      VITE_ALLOW_INDEXING: 'yes',
      VITE_GOOGLE_SITE_VERIFICATION: '<script>bad</script>',
      VITE_BING_SITE_VERIFICATION: 'short',
      VITE_OG_IMAGE_URL: 'ftp://files.example/img.png',
    });
    expect(unsafe.siteUrl).toBe('');
    expect(unsafe.allowIndexing).toBe(false);
    expect(unsafe.robotsContent).toBe('noindex, nofollow');
    expect(unsafe.googleSiteVerification).toBe('');
    expect(unsafe.bingSiteVerification).toBe('');
    expect(unsafe.ogImageUrl).toBe('');
  });

  it('normalizes production and fork branding configuration cleanly', () => {
    const prod = parseSeoEnv({
      VITE_SITE_URL: 'https://shipri.us/ignored-path?a=1',
      VITE_SITE_NAME: 'AcmeDrop',
      VITE_SITE_DESCRIPTION: 'Fast private browser file sharing.',
      VITE_ALLOW_INDEXING: 'true',
      VITE_GOOGLE_SITE_VERIFICATION: 'verify_Token-12345678',
      VITE_BING_SITE_VERIFICATION: 'bingVerify_ABCDEF12',
    });

    expect(prod).toEqual({
      siteUrl: 'https://shipri.us',
      siteName: 'AcmeDrop',
      siteDescription: 'Fast private browser file sharing.',
      allowIndexing: true,
      robotsContent: 'index, follow',
      googleSiteVerification: 'verify_Token-12345678',
      bingSiteVerification: 'bingVerify_ABCDEF12',
      ogImageUrl: 'https://shipri.us/og-image.svg',
    });
  });

  it('builds Schema.org WebApplication + FAQPage JSON-LD and escapes closing script tags', () => {
    const config = parseSeoEnv({
      VITE_SITE_URL: 'https://shipri.us',
      VITE_SITE_NAME: 'Shipri</script><script>alert(1)',
      VITE_ALLOW_INDEXING: 'true',
    });
    const structured = buildStructuredData(config);
    expect(structured['@context']).toBe('https://schema.org');
    expect(structured['@graph']).toHaveLength(2);
    expect(structured['@graph'][0]['@type']).toBe('WebApplication');
    expect(structured['@graph'][0].url).toBe('https://shipri.us/');
    expect(structured['@graph'][1]['@type']).toBe('FAQPage');
    expect(structured['@graph'][1].mainEntity.length).toBeGreaterThanOrEqual(4);

    const serialized = serializeJsonLd(structured);
    expect(serialized).not.toContain('</script>');
    expect(serialized).toContain('\\u003c/script>');
  });

  it('generates discovery assets (robots.txt, sitemap.xml, llms.txt, manifest.webmanifest) from env', () => {
    const privateFork = parseSeoEnv({});
    expect(buildRobotsTxt(privateFork)).toBe('User-agent: *\nDisallow: /\n');
    expect(buildSitemapXml(privateFork)).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" />');

    const publicProd = parseSeoEnv({
      VITE_SITE_URL: 'https://shipri.us',
      VITE_ALLOW_INDEXING: 'true',
      VITE_GOOGLE_SITE_VERIFICATION: 'gsc-verify-token-99',
    });
    const robots = buildRobotsTxt(publicProd);
    expect(robots).toContain('Allow: /');
    expect(robots).toContain('Disallow: /health');
    expect(robots).toContain('Disallow: /ready');
    expect(robots).toContain('Disallow: /metrics');
    expect(robots).toContain('Disallow: /socket.io/');
    expect(robots).toContain('Sitemap: https://shipri.us/sitemap.xml');
    expect(robots).toContain('# GEO summary: https://shipri.us/llms.txt');

    const sitemap = buildSitemapXml(publicProd);
    expect(sitemap).toContain('<loc>https://shipri.us/</loc>');

    const llms = buildLlmsTxt(publicProd);
    expect(llms).toContain('# Shipri');
    expect(llms).toContain('Canonical URL: https://shipri.us/');
    expect(llms).toContain('ECDH P-256 + ML-KEM-768');

    const manifest = JSON.parse(buildWebManifest(publicProd));
    expect(manifest.name).toBe('Shipri');
    expect(manifest.start_url).toBe('/');
    expect(manifest.icons[0].src).toBe('/favicon.svg');

    const tags = buildSeoHeadTags(publicProd);
    expect(tags.some((t) => t.tag === 'link' && t.attrs.rel === 'canonical' && t.attrs.href === 'https://shipri.us/')).toBe(true);
    expect(tags.some((t) => t.tag === 'meta' && t.attrs.name === 'google-site-verification' && t.attrs.content === 'gsc-verify-token-99')).toBe(true);
    expect(tags.some((t) => t.tag === 'script' && t.attrs.type === 'application/ld+json')).toBe(true);
  });

  it('wires Vite plugin hooks cleanly for HTML transformation and bundle asset emission', () => {
    const plugin = createShipriSeoPlugin({
      VITE_SITE_URL: 'https://shipri.us',
      VITE_SITE_NAME: 'ShipriUS',
      VITE_ALLOW_INDEXING: 'true',
      VITE_GOOGLE_SITE_VERIFICATION: 'verify-token-abcdef',
    });

    const transformed = plugin.transformIndexHtml(
      '<html><head><title>Placeholder</title></head><body></body></html>',
    );
    expect(transformed.html).toContain(
      '<title>ShipriUS - End-to-End Encrypted P2P File Sharing</title>',
    );
    expect(
      transformed.tags.some(
        (tag) =>
          tag.tag === 'meta' &&
          tag.attrs.name === 'robots' &&
          tag.attrs.content === 'index, follow',
      ),
    ).toBe(true);

    const emitted = [];
    plugin.generateBundle.call({
      emitFile(asset) {
        emitted.push(asset);
      },
    });
    expect(emitted.map((item) => item.fileName).sort()).toEqual([
      'llms.txt',
      'manifest.webmanifest',
      'robots.txt',
      'sitemap.xml',
    ]);
  });

  it('renders compact entry-only summary footer on / and hides it inside active rooms', () => {
    const entryMarkup = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: createInitialRoomBoardUiState({
          connectionStatus: 'connected',
        }),
      }),
    );
    expect(entryMarkup).toContain('entry-seo-footer');
    expect(entryMarkup).toContain('Direct browser-to-browser WebRTC P2P transfers');

    const activeRoomMarkup = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: createInitialRoomBoardUiState({
          connectionStatus: 'connected',
          roomId: 'K7M9P',
          peerState: 'waiting_for_peer',
        }),
      }),
    );
    expect(activeRoomMarkup).not.toContain('entry-seo-footer');
  });
});
