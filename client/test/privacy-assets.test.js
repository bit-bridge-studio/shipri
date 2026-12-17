import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLIENT_DIR = path.resolve(__dirname, '..');
const CLIENT_SRC_DIR = path.join(CLIENT_DIR, 'src');

function listFilesRecursive(dirPath) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('Zero third-party assets & local typography (#163)', () => {
  it('removes Google Fonts preconnect and stylesheet requests from client/index.html', () => {
    const html = fs.readFileSync(path.join(CLIENT_DIR, 'index.html'), 'utf8');
    expect(html).not.toContain('fonts.googleapis.com');
    expect(html).not.toContain('fonts.gstatic.com');
    expect(html).not.toContain('family=Outfit');
  });

  it('contains zero third-party CDN asset or font URLs across client/src', () => {
    const forbiddenHosts = [
      'fonts.googleapis.com',
      'fonts.gstatic.com',
      'cdn.jsdelivr.net',
      'unpkg.com',
      'cdnjs.cloudflare.com',
    ];
    for (const filePath of listFilesRecursive(CLIENT_SRC_DIR)) {
      const source = fs.readFileSync(filePath, 'utf8');
      for (const host of forbiddenHosts) {
        expect(source, `${path.relative(CLIENT_DIR, filePath)} referenced ${host}`).not.toContain(
          host,
        );
      }
    }
  });

  it('uses local system-ui typography in :root without remote Outfit dependency', () => {
    const css = fs.readFileSync(path.join(CLIENT_SRC_DIR, 'index.css'), 'utf8');
    const rootBlockMatch = /:root\s*\{([\s\S]*?)\}/.exec(css);
    expect(rootBlockMatch).not.toBeNull();
    const fontFamilyMatch = /font-family\s*:\s*([^;]+);/.exec(rootBlockMatch[1]);
    expect(fontFamilyMatch).not.toBeNull();
    const fontStack = fontFamilyMatch[1].trim();
    expect(fontStack.startsWith('system-ui')).toBe(true);
    expect(fontStack).not.toContain('Outfit');
  });
});
