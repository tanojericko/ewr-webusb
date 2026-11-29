// Builds the hostable site into dist/.
//
//   npm run build            full site
//   npm run db               only check and split the database (dist/data/)
//
// Source files stay readable; everything in dist/ is generated. Only index.html, css/, js/,
// img/ and data/ are published: tools/, docs/ and start.cmd never are.
// Set SITE_URL (e.g. https://ewr.example.com) to make the link-preview URLs absolute. Without it they stay
// relative, which most apps (Facebook, Discord, X) ignore.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDatabaseText, formatProblems } from './db-check.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'dist');
const DB_ONLY = process.argv.includes('--db-only');
const SITE_URL = (process.env.SITE_URL || '').replace(/\/+$/, '');

const src = (p) => join(ROOT, p);
const hash = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 10);
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const sizes = [];

let modelFiles = null;

// quiet: written but left out of the size table (the 1,464 model files get one summary line instead).
function emit(rel, buf, quiet = false) {
  const file = join(OUT, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, buf);
  if (!quiet) sizes.push([rel, buf.length, gzipSync(buf, { level: 9 }).length, brotliCompressSync(buf).length]);
}

function hashedName(dir, base, ext, buf) {
  return `${dir}/${base}.${hash(buf)}.${ext}`;
}

// ------------------------------------------------------------------ database

// Splits the database so the page only downloads what it needs: a small index of model names at start-up
// (data/index.<hash>.json, preloaded), then one file per model when it's picked or detected
// (data/m-<hash>/<n>.json, n = position in the index). Each model file is already merged with its
// shared spec and carries its own name, which the app checks. A database change gives every file a new
// name, so cached copies are never mixed with new ones.
function buildDatabase() {
  const { db, count, problems } = checkDatabaseText(readFileSync(src('data/database.json'), 'utf8'));
  if (problems.length) {
    console.error(`
Database check failed:
${formatProblems(problems)}
Nothing was built. Fix data/database.json and run again.`);
    process.exit(1);
  }
  // Keyless (JIG-mode) models live in their own root object; they join the index after the keyed ones.
  const keyless = db.keyless_models || {};
  const names = [...Object.keys(db.models), ...Object.keys(keyless).filter((n) => !Object.hasOwn(db.models, n))];
  const files = names.map((name) => {
    const raw = Object.hasOwn(db.models, name) ? db.models[name] : keyless[name];
    const m = { name, ...(raw.spec ? db.specs[raw.spec] : {}), ...raw };
    delete m.spec;
    m.name = name;
    return Buffer.from(JSON.stringify(m));
  });
  const dir = `m-${hash(Buffer.concat(files))}`;
  let total = 0;
  files.forEach((buf, i) => { emit(`data/${dir}/${i}.json`, buf, true); total += buf.length; });
  const index = Buffer.from(JSON.stringify({ schema_version: db.schema_version, base: `${dir}/`, models: names }));
  const rel = hashedName('data', 'index', 'json', index);
  emit(rel, index);
  modelFiles = { dir, count: files.length, total, example: names.indexOf('L3210') };
  console.log(`Database OK: ${count} models, schema ${db.schema_version}. Split into an index and ${files.length} model files.`);
  return rel;
}

// ------------------------------------------------------------------ site

async function buildSite(dbRel) {
  const esbuild = await import('esbuild');
  const common = { bundle: true, minify: true, write: false, legalComments: 'inline', logLevel: 'warning' };

  const js = await esbuild.build({ ...common, entryPoints: [src('js/app.js')], format: 'esm', target: 'es2020' });
  const jsBuf = Buffer.from(js.outputFiles[0].contents);
  const jsRel = hashedName('js', 'app', 'js', jsBuf);
  emit(jsRel, jsBuf);

  // The CSS goes inside index.html: a separate file costs phones an extra round trip before the first paint.
  const css = await esbuild.build({ ...common, entryPoints: [src('css/style.css')], loader: { '.css': 'css' } });
  const cssText = Buffer.from(css.outputFiles[0].contents).toString('utf8').trim();

  // Images keep their names: link previews need a stable banner URL.
  for (const f of readdirSync(src('img'))) emit(`img/${f}`, readFileSync(src(`img/${f}`)));

  let html = readFileSync(src('index.html'), 'utf8');
  const swap = (from, to) => {
    if (!html.includes(from)) throw new Error(`index.html no longer contains ${from}; update tools/build.mjs`);
    html = html.replaceAll(from, to);
  };
  swap('href="data/database.json"', `href="${dbRel}"`);
  swap('<link rel="stylesheet" href="css/style.css">', () => `<style>${cssText}</style>`);
  swap('src="js/app.js"', `src="${jsRel}"`);
  if (SITE_URL) {
    swap('content="img/banner-1200x630.png"', `content="${SITE_URL}/img/banner-1200x630.png"`);
    html = html.replace('<meta property="og:type"', `<meta property="og:url" content="${SITE_URL}/">\n<meta property="og:type"`);
  }
  html = html.replace(/<!--[\s\S]*?-->\s*/g, '').replace(/^[ \t]+/gm, '').replace(/\n{2,}/g, '\n');
  emit('index.html', Buffer.from(html));

  copyFileSync(src('tools/cloudflare/_headers'), join(OUT, '_headers'));
  // Apache-2.0 asks for the license and NOTICE to travel with the code.
  copyFileSync(src('LICENSE'), join(OUT, 'LICENSE.txt'));
  copyFileSync(src('NOTICE'), join(OUT, 'NOTICE.txt'));
}

// ------------------------------------------------------------------ main

rmSync(OUT, { recursive: true, force: true });
const dbRel = buildDatabase();
if (!DB_ONLY) await buildSite(dbRel);

console.log('\nFile                                   raw        gzip      brotli');
let t = [0, 0, 0];
for (const [rel, raw, gz, br] of sizes) {
  console.log(`${rel.padEnd(36)} ${kb(raw).padStart(10)} ${kb(gz).padStart(10)} ${kb(br).padStart(10)}`);
  t = [t[0] + raw, t[1] + gz, t[2] + br];
}
console.log(`${'total (first visit, before a model)'.padEnd(36)} ${kb(t[0]).padStart(10)} ${kb(t[1]).padStart(10)} ${kb(t[2]).padStart(10)}`);
if (modelFiles) {
  console.log(`
${modelFiles.count} model files in data/${modelFiles.dir}/: ${kb(modelFiles.total)} in all, ${kb(modelFiles.total / modelFiles.count)} on average`);
  if (modelFiles.example >= 0) {
    const buf = readFileSync(join(OUT, 'data', modelFiles.dir, `${modelFiles.example}.json`));
    console.log(`L3210 (${modelFiles.example}.json): ${kb(buf.length)} raw, ${kb(brotliCompressSync(buf).length)} brotli`);
  }
}
if (!SITE_URL && !DB_ONLY) console.log('\nSITE_URL not set: link-preview URLs stay relative.');
