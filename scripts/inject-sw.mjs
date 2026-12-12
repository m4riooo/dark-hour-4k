// Injects the hashed build assets into dist/sw.js so the PWA can boot offline
// on the very first install (before the SW controls any page).
// Runs automatically as part of `npm run build`.
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
const swPath = path.join(distDir, 'sw.js');

async function listFiles(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(path.join(dir, entry.name), relative)));
    } else {
      files.push(relative);
    }
  }
  return files;
}

async function main() {
  const sw = await readFile(swPath, 'utf8');
  const cacheMarker = "const CACHE_NAME = 'dark-hour-4k-dev';";
  const assetsMarker = 'const BUILD_ASSETS = [];';
  if (!sw.includes(cacheMarker) || !sw.includes(assetsMarker)) {
    throw new Error('dist/sw.js não contém os marcadores de build esperados.');
  }

  const assets = (await listFiles(path.join(distDir, 'assets')))
    .filter((file) => /\.(js|css)$/.test(file))
    .sort()
    .map((file) => `./assets/${file}`);

  const indexHtml = await readFile(path.join(distDir, 'index.html'));
  const hash = createHash('sha1')
    .update(indexHtml)
    .update(assets.join('\n'))
    .update(sw)
    .digest('hex')
    .slice(0, 12);

  const output = sw
    .replace(cacheMarker, `const CACHE_NAME = 'dark-hour-4k-${hash}';`)
    .replace(assetsMarker, `const BUILD_ASSETS = ${JSON.stringify(assets)};`);

  await writeFile(swPath, output, 'utf8');
  console.log(`sw.js: hash ${hash}, ${assets.length} assets precacheados`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
