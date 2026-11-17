// Pulls database.json from upstream RxNaison/Epson-Waste-Reset into data/database.json.
//
//   node tools/sync-database.mjs     (run daily by .github/workflows/sync-database.yml, or by hand)
//
// Copies upstream's file byte for byte when it differs, runs the same checks as the build, and writes a
// pull request description listing what changed. In GitHub Actions it sets the outputs changed, ok,
// title and body_path. It never deploys anything itself: a person reviews and merges the pull request.

import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { checkDatabaseText, formatProblems } from './db-check.mjs';

const UPSTREAM = 'RxNaison/Epson-Waste-Reset';
const BRANCH = 'main';
const RAW_URL = `https://raw.githubusercontent.com/${UPSTREAM}/${BRANCH}/database.json`;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL = join(ROOT, 'data', 'database.json');

const api = async (path) => {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'ewr-webusb-database-sync' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const r = await fetch(`https://api.github.com/repos/${UPSTREAM}${path}`, { headers });
  return r.ok ? r.json() : null;
};

function output(values) {
  if (process.env.GITHUB_OUTPUT) {
    for (const [k, v] of Object.entries(values)) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
  }
}

// Each model with its spec merged in, so a change to a shared spec shows up on every model using it.
function resolvedModels(db) {
  const out = new Map();
  if (!db?.models) return out;
  for (const [name, raw] of Object.entries(db.models)) {
    out.set(name, JSON.stringify({ ...(raw.spec && db.specs ? db.specs[raw.spec] : {}), ...raw, spec: undefined }));
  }
  return out;
}

function nameList(names, max = 40) {
  if (!names.length) return '_none_';
  const sorted = [...names].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return sorted.slice(0, max).map((n) => `\`${n}\``).join(', ') + (sorted.length > max ? `, … and ${sorted.length - max} more` : '');
}

// ------------------------------------------------------------------ main

const res = await fetch(RAW_URL);
if (!res.ok) { console.error(`Couldn't download ${RAW_URL}: HTTP ${res.status}`); process.exit(1); }
const upstreamText = await res.text();
const localText = readFileSync(LOCAL, 'utf8');

if (upstreamText === localText) {
  console.log('data/database.json already matches upstream. Nothing to do.');
  output({ changed: 'false' });
  process.exit(0);
}

const [commits, release] = await Promise.all([
  api(`/commits?path=database.json&sha=${BRANCH}&per_page=1`),
  api('/releases/latest'),
]);
const commit = commits?.[0];
const shortSha = commit ? commit.sha.slice(0, 7) : 'unknown';

const check = checkDatabaseText(upstreamText);
const ok = check.problems.length === 0;
let old = null;
try { old = JSON.parse(localText); } catch { /* local file broken: everything counts as new */ }

const before = resolvedModels(old);
const after = resolvedModels(check.db);
const added = [...after.keys()].filter((n) => !before.has(n));
const removed = [...before.keys()].filter((n) => !after.has(n));
const changed = [...after.keys()].filter((n) => before.has(n) && before.get(n) !== after.get(n));

writeFileSync(LOCAL, upstreamText);

const title = ok
  ? `Update printer database from upstream (${shortSha})`
  : `Upstream database update needs attention (${shortSha})`;

const body = `${ok
  ? 'Upstream changed `database.json`. It passed every check the build runs.'
  : '**Upstream changed `database.json`, but it fails the build checks**, so this pull request is a draft and can\'t be deployed as is. If the format changed, the app needs updating before this can be merged.'}

| | |
| --- | --- |
| Upstream | [${UPSTREAM}](https://github.com/${UPSTREAM}) |
| Latest commit to the database | ${commit ? `[\`${shortSha}\`](${commit.html_url}) ${commit.commit.message.split('\n')[0]} (${commit.commit.committer.date.slice(0, 10)})` : 'unknown'} |
| Latest upstream release | ${release ? `[${release.tag_name}](${release.html_url})` : 'unknown'} |
| Schema version | ${old?.schema_version ?? '?'} → ${check.db?.schema_version ?? '?'} |
| Models | ${before.size} → ${after.size} |
${ok ? '' : `
### Failed checks

${formatProblems(check.problems)}
`}
### Models added (${added.length})

${nameList(added)}

### Models removed (${removed.length})

${nameList(removed)}

### Models whose data changed (${changed.length})

${nameList(changed)}

### Before merging

- Skim the diff for the models you can test (for example \`L3210\`, \`L120\`).
- If upstream's release notes mention new database fields, check the app uses them.
- The Cloudflare preview for this branch lets you read a printer with the new data before it goes live.

_Opened by the daily database sync (\`.github/workflows/sync-database.yml\`)._
`;

const bodyPath = join(process.env.RUNNER_TEMP || tmpdir(), 'database-sync-pr.md');
writeFileSync(bodyPath, body);

console.log(`${title}\n  added ${added.length}, removed ${removed.length}, changed ${changed.length}, checks ${ok ? 'passed' : 'FAILED'}`);
if (!ok) console.log(formatProblems(check.problems));
console.log(`Pull request text: ${bodyPath}`);
output({ changed: 'true', ok: String(ok), title, body_path: bodyPath });
