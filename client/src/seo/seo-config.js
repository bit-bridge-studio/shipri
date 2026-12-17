export const DEFAULT_SITE_NAME = 'Shipri';
export const DEFAULT_SITE_DESCRIPTION =
  'End-to-end encrypted peer-to-peer file sharing directly in your browser using WebRTC and post-quantum hybrid cryptography. No cloud uploads, no accounts, no file size caps.';

const VERIFICATION_TOKEN_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

function sanitizeText(raw, fallback, maxLength) {
  if (typeof raw !== 'string') {
    return fallback;
  }
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    return fallback;
  }
  return cleaned.slice(0, maxLength);
}

function normalizeHttpUrl(rawUrl, { keepPath = false } = {}) {
  if (typeof rawUrl !== 'string') {
    return '';
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return '';
    }
    if (!keepPath) {
      return parsed.origin;
    }
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function normalizeVerificationToken(rawToken) {
  if (typeof rawToken !== 'string') {
    return '';
  }
  const trimmed = rawToken.trim();
  return VERIFICATION_TOKEN_PATTERN.test(trimmed) ? trimmed : '';
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Parses Vite environment variables controlling fork branding, crawler indexing,
 * and search-engine verification without hardcoding deployment domains.
 */
export function parseSeoEnv(env = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const siteUrl = normalizeHttpUrl(safeEnv.VITE_SITE_URL, { keepPath: false });
  const siteName = sanitizeText(safeEnv.VITE_SITE_NAME, DEFAULT_SITE_NAME, 80);
  const siteDescription = sanitizeText(
    safeEnv.VITE_SITE_DESCRIPTION,
    DEFAULT_SITE_DESCRIPTION,
    300,
  );
  const allowIndexing =
    String(safeEnv.VITE_ALLOW_INDEXING ?? '').trim().toLowerCase() === 'true';
  const robotsContent = allowIndexing ? 'index, follow' : 'noindex, nofollow';
  const googleSiteVerification = normalizeVerificationToken(
    safeEnv.VITE_GOOGLE_SITE_VERIFICATION,
  );
  const bingSiteVerification = normalizeVerificationToken(
    safeEnv.VITE_BING_SITE_VERIFICATION,
  );
  const explicitOgImage = normalizeHttpUrl(safeEnv.VITE_OG_IMAGE_URL, {
    keepPath: true,
  });
  const ogImageUrl = explicitOgImage || (siteUrl ? `${siteUrl}/og-image.svg` : '');

  return Object.freeze({
    siteUrl,
    siteName,
    siteDescription,
    allowIndexing,
    robotsContent,
    googleSiteVerification,
    bingSiteVerification,
    ogImageUrl,
  });
}

/**
 * Builds Schema.org WebApplication and FAQPage JSON-LD for search engines
 * and AI answer engines (GEO).
 */
export function buildStructuredData(config) {
  const webApplication = {
    '@type': 'WebApplication',
    name: config.siteName,
    description: config.siteDescription,
    applicationCategory: 'UtilitiesApplication',
    operatingSystem: 'Any',
    browserRequirements: 'Requires WebRTC and Web Crypto API support',
    isAccessibleForFree: true,
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
    },
    featureList: [
      'Direct browser-to-browser WebRTC P2P file transfer',
      'Hybrid ECDH P-256 + ML-KEM-768 key agreement with AES-256-GCM encryption',
      'Zero server file storage or plaintext metadata visibility',
      'Direct-to-disk streaming up to the 256 TB protocol ceiling',
      'Local LAN P2P detection and opt-in Nearby Wi-Fi room discovery',
      'Non-blocking visual safety fingerprint for MITM verification',
    ],
  };

  if (config.siteUrl) {
    webApplication.url = `${config.siteUrl}/`;
  }

  const faqPage = {
    '@type': 'FAQPage',
    mainEntity: [
      {
        '@type': 'Question',
        name: `Does ${config.siteName} upload files to a server?`,
        acceptedAnswer: {
          '@type': 'Answer',
          text: `${config.siteName} transfers files directly peer-to-peer between browsers over WebRTC DataChannels. The signaling server only relays room codes, WebRTC negotiation messages, and public key-exchange payloads, never file contents or plaintext file metadata.`,
        },
      },
      {
        '@type': 'Question',
        name: `How does ${config.siteName} encrypt transfers?`,
        acceptedAnswer: {
          '@type': 'Answer',
          text: 'Every room derives a fresh 256-bit master key using ephemeral ECDH P-256 combined with post-quantum ML-KEM-768 and HKDF-SHA256, then encrypts metadata and file chunks with AES-256-GCM inside the browser.',
        },
      },
      {
        '@type': 'Question',
        name: 'Is there a cloud upload size limit?',
        acceptedAnswer: {
          '@type': 'Answer',
          text: 'There is no server storage cap because files never pass through server storage. Supported Chromium browsers stream directly to disk up to the 256 TB protocol limit, while Firefox and Safari stream safely through OPFS or bounded memory fallbacks.',
        },
      },
      {
        '@type': 'Question',
        name: 'How do Nearby rooms and Local LAN P2P work?',
        acceptedAnswer: {
          '@type': 'Answer',
          text: 'A waiting peer can opt in to share their room on the same local network using the Visible on this network switch, allowing nearby devices to join in one click while keeping end-to-end encryption and Local LAN P2P direct transfers active.',
        },
      },
    ],
  };

  return {
    '@context': 'https://schema.org',
    '@graph': [webApplication, faqPage],
  };
}

/**
 * Serializes JSON-LD safely without allowing premature </script> breakout.
 */
export function serializeJsonLd(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

/**
 * Builds Vite HTML tag descriptors injected into <head> of index.html.
 */
export function buildSeoHeadTags(config) {
  const pageTitle = `${config.siteName} - End-to-End Encrypted P2P File Sharing`;
  const tags = [
    {
      tag: 'meta',
      attrs: { name: 'description', content: config.siteDescription },
      injectTo: 'head',
    },
    {
      tag: 'meta',
      attrs: { name: 'robots', content: config.robotsContent },
      injectTo: 'head',
    },
    {
      tag: 'meta',
      attrs: { name: 'theme-color', content: '#0d0f12' },
      injectTo: 'head',
    },
    {
      tag: 'link',
      attrs: { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
      injectTo: 'head',
    },
    {
      tag: 'link',
      attrs: { rel: 'manifest', href: '/manifest.webmanifest' },
      injectTo: 'head',
    },
    {
      tag: 'meta',
      attrs: { property: 'og:type', content: 'website' },
      injectTo: 'head',
    },
    {
      tag: 'meta',
      attrs: { property: 'og:site_name', content: config.siteName },
      injectTo: 'head',
    },
    {
      tag: 'meta',
      attrs: { property: 'og:title', content: pageTitle },
      injectTo: 'head',
    },
    {
      tag: 'meta',
      attrs: { property: 'og:description', content: config.siteDescription },
      injectTo: 'head',
    },
    {
      tag: 'meta',
      attrs: {
        name: 'twitter:card',
        content: config.ogImageUrl ? 'summary_large_image' : 'summary',
      },
      injectTo: 'head',
    },
    {
      tag: 'meta',
      attrs: { name: 'twitter:title', content: pageTitle },
      injectTo: 'head',
    },
    {
      tag: 'meta',
      attrs: { name: 'twitter:description', content: config.siteDescription },
      injectTo: 'head',
    },
  ];

  if (config.siteUrl) {
    const canonicalUrl = `${config.siteUrl}/`;
    tags.push({
      tag: 'link',
      attrs: { rel: 'canonical', href: canonicalUrl },
      injectTo: 'head',
    });
    tags.push({
      tag: 'meta',
      attrs: { property: 'og:url', content: canonicalUrl },
      injectTo: 'head',
    });
  }

  if (config.ogImageUrl) {
    tags.push({
      tag: 'meta',
      attrs: { property: 'og:image', content: config.ogImageUrl },
      injectTo: 'head',
    });
    tags.push({
      tag: 'meta',
      attrs: { name: 'twitter:image', content: config.ogImageUrl },
      injectTo: 'head',
    });
  }

  if (config.googleSiteVerification) {
    tags.push({
      tag: 'meta',
      attrs: {
        name: 'google-site-verification',
        content: config.googleSiteVerification,
      },
      injectTo: 'head',
    });
  }

  if (config.bingSiteVerification) {
    tags.push({
      tag: 'meta',
      attrs: {
        name: 'msvalidate.01',
        content: config.bingSiteVerification,
      },
      injectTo: 'head',
    });
  }

  tags.push({
    tag: 'script',
    attrs: { type: 'application/ld+json' },
    children: serializeJsonLd(buildStructuredData(config)),
    injectTo: 'head',
  });

  return tags;
}

/**
 * Generates robots.txt blocking operational routes and toggling crawl access
 * via VITE_ALLOW_INDEXING.
 */
export function buildRobotsTxt(config) {
  if (!config.allowIndexing) {
    return 'User-agent: *\nDisallow: /\n';
  }
  const lines = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /health',
    'Disallow: /ready',
    'Disallow: /metrics',
    'Disallow: /socket.io/',
  ];
  if (config.siteUrl) {
    lines.push('', `Sitemap: ${config.siteUrl}/sitemap.xml`);
    lines.push(`# GEO summary: ${config.siteUrl}/llms.txt`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Generates XML sitemap listing the canonical root entry point when configured.
 */
export function buildSitemapXml(config) {
  if (!config.siteUrl) {
    return (
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" />\n'
    );
  }
  const loc = escapeXml(`${config.siteUrl}/`);
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    '  <url>\n' +
    `    <loc>${loc}</loc>\n` +
    '    <changefreq>weekly</changefreq>\n' +
    '    <priority>1.0</priority>\n' +
    '  </url>\n' +
    '</urlset>\n'
  );
}

/**
 * Generates an llms.txt summary document for AI answer engines (GEO) and forks.
 */
export function buildLlmsTxt(config) {
  const lines = [
    `# ${config.siteName}`,
    '',
    `> ${config.siteDescription}`,
    '',
  ];
  if (config.siteUrl) {
    lines.push(`Canonical URL: ${config.siteUrl}/`, '');
  }
  lines.push(
    '## Overview',
    '',
    `${config.siteName} is an open-source, browser-based peer-to-peer file sharing application. Both participants open a short five-character room link (for example, /K7M9P) and exchange files directly over WebRTC DataChannels without cloud storage or user accounts.`,
    '',
    '## Core Capabilities',
    '',
    '- Equal-peer shared file board: either peer can advertise and download files concurrently.',
    '- Hybrid post-quantum key agreement: ephemeral ECDH P-256 + ML-KEM-768 + HKDF-SHA256.',
    '- Application-layer AES-256-GCM encryption on both metadata control messages and binary chunks.',
    '- Non-blocking visual safety fingerprint for out-of-band MITM verification.',
    '- Direct-to-disk streaming via File System Access API (up to 256 TB protocol limit) with OPFS/Blob fallbacks.',
    '- Local LAN P2P detection and opt-in Nearby Wi-Fi room discovery.',
    '',
    '## Security and Privacy',
    '',
    '- Rooms exist only in server memory for active sessions and clean up automatically when empty.',
    '- Raw encryption keys, file names, sizes, and file contents never touch HTTP logs, URLs, or signaling servers.',
    '',
    '## Self-Hosting and Fork Configuration',
    '',
    '- Deployments can customize branding and crawler discovery via `VITE_SITE_URL`, `VITE_SITE_NAME`, `VITE_SITE_DESCRIPTION`, `VITE_ALLOW_INDEXING`, `VITE_GOOGLE_SITE_VERIFICATION`, `VITE_BING_SITE_VERIFICATION`, and `VITE_OG_IMAGE_URL`.',
    '',
  );
  return lines.join('\n');
}

/**
 * Generates manifest.webmanifest JSON metadata for browser installability.
 */
export function buildWebManifest(config) {
  return `${JSON.stringify(
    {
      name: config.siteName,
      short_name: config.siteName,
      description: config.siteDescription,
      start_url: '/',
      display: 'standalone',
      background_color: '#0d0f12',
      theme_color: '#0d0f12',
      icons: [
        {
          src: '/favicon.svg',
          sizes: 'any',
          type: 'image/svg+xml',
          purpose: 'any maskable',
        },
      ],
    },
    null,
    2,
  )}\n`;
}
