import { loadEnv } from 'vite';
import {
  buildLlmsTxt,
  buildRobotsTxt,
  buildSeoHeadTags,
  buildSitemapXml,
  buildWebManifest,
  parseSeoEnv,
} from './seo-config.js';

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Vite plugin injecting environment-configured SEO/GEO metadata into index.html
 * and emitting discovery assets (robots.txt, sitemap.xml, llms.txt, manifest.webmanifest).
 */
export function createShipriSeoPlugin(explicitEnv = null) {
  let seoConfig = parseSeoEnv(explicitEnv ?? {});

  const staticAssets = () => ({
    '/robots.txt': {
      fileName: 'robots.txt',
      contentType: 'text/plain; charset=utf-8',
      source: buildRobotsTxt(seoConfig),
    },
    '/sitemap.xml': {
      fileName: 'sitemap.xml',
      contentType: 'application/xml; charset=utf-8',
      source: buildSitemapXml(seoConfig),
    },
    '/llms.txt': {
      fileName: 'llms.txt',
      contentType: 'text/plain; charset=utf-8',
      source: buildLlmsTxt(seoConfig),
    },
    '/manifest.webmanifest': {
      fileName: 'manifest.webmanifest',
      contentType: 'application/manifest+json; charset=utf-8',
      source: buildWebManifest(seoConfig),
    },
  });

  return {
    name: 'shipri-seo-geo',
    configResolved(resolvedConfig) {
      const fileEnv = loadEnv(resolvedConfig.mode, resolvedConfig.root, 'VITE_');
      const mergedEnv = {
        ...fileEnv,
        ...process.env,
        ...(explicitEnv && typeof explicitEnv === 'object' ? explicitEnv : {}),
      };
      seoConfig = parseSeoEnv(mergedEnv);
    },
    transformIndexHtml(html) {
      const pageTitle = `${escapeHtml(seoConfig.siteName)} - End-to-End Encrypted P2P File Sharing`;
      const updatedHtml = html.replace(
        /<title>[\s\S]*?<\/title>/i,
        `<title>${pageTitle}</title>`,
      );
      return {
        html: updatedHtml,
        tags: buildSeoHeadTags(seoConfig),
      };
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const requestPath = (req.url || '').split('?')[0];
        const asset = staticAssets()[requestPath];
        if (!asset) {
          next();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', asset.contentType);
        res.end(asset.source);
      });
    },
    generateBundle() {
      for (const asset of Object.values(staticAssets())) {
        this.emitFile({
          type: 'asset',
          fileName: asset.fileName,
          source: asset.source,
        });
      }
    },
  };
}

