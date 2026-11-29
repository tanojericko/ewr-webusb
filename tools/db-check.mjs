// Safety checks for data/database.json, shared by tools/build.mjs and tools/sync-database.mjs.
// The database decides which bytes get written to a printer, so a file that fails here is never deployed.

export const SCHEMA_VERSION = 4; // the database format js/ewr-core.js understands
export const MIN_MODELS = 1000;  // 1,464 today (1,450 keyed + 14 JIG); far fewer means a truncated or wrong file

const isAddr = (a) => Number.isInteger(a) && a >= 0 && a <= 0xffff;
const isByte = (v) => Number.isInteger(v) && v >= 0 && v <= 0xff;

// Parses and checks database text. Returns { db, count, problems }; problems is empty when it passed.
export function checkDatabaseText(text) {
  let db;
  try { db = JSON.parse(text); } catch (e) { return { db: null, count: 0, problems: [`not valid JSON (${e.message})`] }; }
  return { db, ...checkDatabase(db) };
}

export function checkDatabase(db) {
  if (!db || typeof db !== 'object' || typeof db.models !== 'object') return { count: 0, problems: ['no "models" object'] };
  const problems = [];
  if (db.schema_version !== SCHEMA_VERSION) {
    problems.push(`schema_version is ${JSON.stringify(db.schema_version)}, expected ${SCHEMA_VERSION}: the app needs updating for the new format`);
  }
  const names = Object.keys(db.models);
  if (names.length < MIN_MODELS) problems.push(`only ${names.length} models (expected at least ${MIN_MODELS})`);
  const specs = db.specs || {};
  // Keyless models are read and written in JIG mode, so they carry no keys.
  const keyless = db.keyless_models && typeof db.keyless_models === 'object' ? db.keyless_models : {};
  const entries = [...names.map((n) => [n, db.models[n], false]), ...Object.keys(keyless).filter((n) => !Object.hasOwn(db.models, n)).map((n) => [n, keyless[n], true])];
  for (const [name, raw, isKeyless] of entries) {
    if (!raw || typeof raw !== 'object') { problems.push(`${name}: not an object`); continue; }
    if (raw.spec !== undefined && !specs[raw.spec]) { problems.push(`${name}: spec "${raw.spec}" doesn't exist`); continue; }
    const m = { ...(raw.spec ? specs[raw.spec] : {}), ...raw };
    if (isKeyless && m.access !== 'jig') problems.push(`${name}: keyless model without "access": "jig"`);
    if (!isKeyless && m.rkey === undefined) problems.push(`${name}: no read key (rkey)`);
    for (const g of m.pad_groups || []) {
      if (!Array.isArray(g.addresses) || !g.addresses.every(isAddr)) problems.push(`${name}: a pad group has bad addresses`);
      if (g.reset !== undefined && (!Array.isArray(g.reset) || !g.reset.every(isByte))) problems.push(`${name}: a pad group has bad reset values`);
    }
  }
  return { count: entries.length, problems };
}

export function formatProblems(problems, max = 20) {
  return problems.slice(0, max).map((p) => `- ${p}`).join('\n') + (problems.length > max ? `\n- … and ${problems.length - max} more` : '');
}
