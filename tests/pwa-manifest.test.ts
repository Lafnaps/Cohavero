import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveStaticAsset } from '../src/http-encoding.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const PUBLIC_DIR = path.join(REPO, 'public');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngSize(filePath: string) {
  const bytes = fs.readFileSync(filePath);
  assert.ok(bytes.length >= 24, `${filePath} must be a valid PNG`);
  assert.deepEqual(bytes.subarray(0, 8), PNG_SIGNATURE, `${filePath} missing PNG signature`);
  assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR', `${filePath} missing IHDR chunk`);
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

test('index.html links standalone PWA manifest and mobile app metadata without breaking viewport', () => {
  const html = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8');
  assert.match(html, /<html lang="en" dir="ltr">/);
  assert.doesNotMatch(html, /<script(?![^>]*(?:^|\s)src\s*=)[^>]*>/i, 'index.html must not contain inline scripts under CSP script-src self');
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest"\/>/);
  assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\/icons\/apple-touch-icon\.png"\/>/);
  assert.match(html, /<meta name="theme-color" content="#0b1523"\/>/);
  assert.match(html, /<meta name="mobile-web-app-capable" content="yes"\/>/);
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes"\/>/);
  assert.match(html, /interactive-widget=resizes-content/);
  assert.doesNotMatch(html, /viewport-fit=cover/);
});

test('manifest.webmanifest defines standalone Cohavero PWA with verified PNG icons', () => {
  const manifestPath = path.join(PUBLIC_DIR, 'manifest.webmanifest');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.id, '/');
  assert.equal(manifest.name, 'Cohavero');
  assert.equal(manifest.short_name, 'Cohavero');
  assert.equal(manifest.lang, 'en');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.background_color, '#0b1523');
  assert.equal(manifest.theme_color, '#0b1523');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);

  const byKey = new Map<string, any>();
  for (const icon of manifest.icons) {
    assert.equal(icon.type, 'image/png');
    assert.match(icon.src, /^\/icons\/[a-z0-9-]+\.png$/);
    const [expectedW, expectedH] = String(icon.sizes).split('x').map(Number);
    const diskPath = path.join(PUBLIC_DIR, icon.src.replace(/^\//, ''));
    assert.ok(fs.existsSync(diskPath), `Missing icon file: ${diskPath}`);
    const actual = readPngSize(diskPath);
    assert.equal(actual.width, expectedW, `${icon.src} width mismatch`);
    assert.equal(actual.height, expectedH, `${icon.src} height mismatch`);
    byKey.set(`${icon.sizes}:${icon.purpose}`, icon);
  }

  assert.ok(byKey.has('192x192:any'), 'Manifest must include 192x192 any icon');
  assert.ok(byKey.has('512x512:any'), 'Manifest must include 512x512 any icon');
  assert.ok(byKey.has('512x512:maskable'), 'Manifest must include 512x512 maskable icon');

  const appleTouch = readPngSize(path.join(PUBLIC_DIR, 'icons', 'apple-touch-icon.png'));
  assert.deepEqual(appleTouch, { width: 180, height: 180 });
});

test('resolveStaticAsset serves manifest.webmanifest with application/manifest+json and no-cache', (t) => {
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), 'pwa-static-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'index.html'), '<html></html>');
  fs.copyFileSync(path.join(PUBLIC_DIR, 'manifest.webmanifest'), path.join(root, 'manifest.webmanifest'));
  fs.mkdirSync(path.join(root, 'icons'), { recursive: true });
  fs.copyFileSync(path.join(PUBLIC_DIR, 'icons', 'icon-192.png'), path.join(root, 'icons', 'icon-192.png'));
  fs.writeFileSync(path.join(root, 'meta.json'), '{"ok":true}');

  const manifestAsset = resolveStaticAsset(root, '/manifest.webmanifest', 'br, gzip');
  assert.equal(manifestAsset.contentType, 'application/manifest+json; charset=utf-8');
  assert.equal(manifestAsset.cacheControl, 'no-cache');
  assert.equal(manifestAsset.encoding, null);

  const iconAsset = resolveStaticAsset(root, '/icons/icon-192.png', 'br, gzip');
  assert.equal(iconAsset.contentType, 'image/png');
  assert.equal(iconAsset.cacheControl, 'public, max-age=3600');

  const jsonAsset = resolveStaticAsset(root, '/meta.json', 'br, gzip');
  assert.equal(jsonAsset.contentType, 'application/json; charset=utf-8');
});
