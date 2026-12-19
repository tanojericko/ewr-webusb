import {
  EPSON_VID, WebUsbTransport, describeInterfaces, readPrinter, resolveModel, modelNames,
  matchModel, counterSpecs, evaluateCounter,
} from './ewr-core.js';
import { resetWastePads, safePlanReset } from './ewr-reset.js';
import { ACTIONS, runMaintenance, routeFor, cleaningLevels } from './ewr-maintenance.js';

const $ = (id) => document.getElementById(id);
const isWindows = /Windows/i.test(navigator.userAgent);
// The printer database. Built site: db.models fills one model at a time (ensureModel) from the split
// files listed in the index. Unbuilt source: the whole data/database.json at once. No built-in models.
let db = { models: {} };
let allNames = [];      // every selectable model, for the menu and USB name matching
let modelBase = null;   // split database: URL of the folder with one file per model
const modelLoads = new Map();
let device = null;
let ifaces = [];
let busy = false;
// Set by a read that completed the D4 handshake: {model, iface}. The reset
// button only unlocks for that same model and interface.
let lastGood = null;

function updateResetButton() {
  const model = resolveModel(db, $('model').value);
  // Database 1.6: an entry may have a read key but no reset addresses yet,
  // or a write path the loader rejects. A JIG model (SX110 family) needs no key.
  const resettable = !!(model && (model.wkey || model.jig) && safePlanReset(model).length);
  $('reset').disabled = busy || !device || !lastGood || !resettable
    || lastGood.model !== $('model').value || lastGood.iface !== $('iface').value;
  $('reset').title = model && !resettable ? `${model.name} can't be reset here: no usable reset data in the database.` : '';
  // Reading needs a printer, an interface and a model.
  $('read').disabled = busy || !device || !$('iface').value || !model;
  $('read').title = device && !model ? 'Select your printer model first.' : '';
  // What's still missing before a reset, so a disabled button explains itself.
  const readHere = !!(lastGood && lastGood.model === $('model').value && lastGood.iface === $('iface').value);
  const checks = [
    [!!device, 'Printer connected'],
    [readHere, readHere ? 'Counters read on this model and interface' : 'Read the printer with this model and interface'],
    [resettable, !model ? 'Select your printer model' : resettable ? `Reset data available for ${model.name}` : `No reset data for ${model.name} in the database`, !!model && !resettable],
  ];
  $('reset-checks').innerHTML = checks.map(([ok, text, bad]) =>
    `<li class="${ok ? 'ok' : bad ? 'bad' : ''}"><span class="ck" aria-hidden="true"></span>${esc(text)}</li>`).join('');
  updateMaintenance();
  updateChrome();
}

// ------------------------------------------------------------------ dashboard chrome

// Connection pill and the step list in the sidebar.
function updateChrome() {
  const pill = $('conn');
  const ready = !!(device && lastGood && lastGood.iface === $('iface').value);
  pill.className = 'pill' + (busy ? ' busy' : ready ? ' ready' : device ? ' connected' : '');
  // Once a printer is open, choosing another is no longer the next step, so it steps back visually.
  $('connect').classList.toggle('ghost', !!device);
  const name = device ? (device.productName || 'Epson printer') : '';
  const [label, sub] = busy ? ['Working', ready ? lastGood.model : name]
    : ready ? ['Ready', lastGood.model]
    : device ? ['Connected', name]
    : ['No printer', ''];
  pill.querySelector('.p-label').textContent = label;
  pill.querySelector('.p-sub').textContent = sub;
  pill.title = sub ? `${label}: ${sub}` : label;
  const done = [!!device, !!device && !!$('iface').value, ready, false];
  const active = done.indexOf(false);
  done.forEach((d, i) => {
    const li = $(`st-${i + 1}`);
    li.classList.toggle('done', d);
    li.classList.toggle('active', i === active);
    if (i === active) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
  });
}

// On narrow screens the steps dock to the bottom of the screen; pad the page by their height
// (it changes when labels wrap) so the footer never hides behind them.
new ResizeObserver(([e]) => document.documentElement.style.setProperty('--steps-h', `${e.borderBoxSize[0].blockSize}px`))
  .observe(document.querySelector('.steps-card'));

// Theme: follows the OS unless the viewer picked one. The choice lives in <meta name="color-scheme">
// ("light dark" = follow the OS), which the CSS maps to color-scheme. The inline script in <head> applies a
// saved choice before first paint; this keeps the toggle, the meta and other tabs in sync.
(function initTheme() {
  const KEY = 'ewr-theme';
  const meta = document.querySelector('meta[name="color-scheme"]');
  const sysDark = matchMedia('(prefers-color-scheme: dark)');
  const pinned = () => (meta.content === 'light' || meta.content === 'dark' ? meta.content : null);
  const apply = (t) => { meta.content = t === 'light' || t === 'dark' ? t : 'light dark'; };
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch { /* storage blocked */ }
  apply(saved);
  $('theme').addEventListener('click', () => {
    const sys = sysDark.matches ? 'dark' : 'light';
    const next = (pinned() || sys) === 'dark' ? 'light' : 'dark';
    // Flipping back to what the OS shows undoes the override, so the page follows the OS again.
    const store = next === sys ? null : next;
    apply(store);
    try { if (store) localStorage.setItem(KEY, store); else localStorage.removeItem(KEY); } catch { /* storage blocked */ }
  });
  addEventListener('storage', (e) => { if (e.key === KEY || e.key === null) apply(e.newValue); });
})();

const level = (pct) => (pct === null ? 'none' : pct >= 100 ? 'err' : pct >= 80 ? 'warn' : 'ok');
const LEVEL_CHIP = { ok: 'Healthy', warn: 'Getting full', err: 'Full · reset needed', none: 'Not read' };

// Pad gauges, drawn like the printer's nozzle-check staircase: STEPS bars rising left to right, filled in
// ink one per 5%. Steps past 80% fill amber, and a full pad fills red. `values` null draws the empty state.
const STEPS = 20;
let shownValues = null;     // {model, values} behind the gauges, kept across model switches
function renderGauges(model, values) {
  shownValues = values ? { model: model.name, values } : null;
  const specs = model ? counterSpecs(model) : [];
  const box = $('gauges');
  $('pad-alert').textContent = '';
  if (!specs.length) {
    box.innerHTML = `<div class="hero-empty">${model ? `${esc(model.name)} has no readable pad counter in the database; only the printer's own error code says whether a pad is full.` : 'Connect your printer and its model is picked automatically, or select it in the Printer panel.'}</div>`;
    $('hero-sub').textContent = model ? '' : 'Read the printer to see how full its pads are.';
    return;
  }
  const pads = specs.map((c) => (values ? evaluateCounter(c, values) : { desc: c.desc, max: c.max, complete: false, percent: null }));
  const stair = Array.from({ length: STEPS }, (_, i) =>
    `<i style="--h:${24 + i * 4}%;--i:${i}"${i >= STEPS * 0.8 ? ' class="hi"' : ''}></i>`).join('');
  box.innerHTML = pads.map((p, i) => {
    const pct = p.complete ? p.percent : null;
    const lv = level(pct);
    const big = !p.complete ? '—' : pct !== null ? `${pct}<small>%</small>` : p.value.toLocaleString();
    const raw = p.complete ? `${p.value.toLocaleString()} / ${p.max ? p.max.toLocaleString() : '?'}` : p.max ? `max ${p.max.toLocaleString()}` : '';
    return `<div class="gauge lvl-${lv}">
      <div class="g-head"><span class="g-name">${esc(p.desc)}</span><span class="g-pct">${big}</span></div>
      <div class="stair" data-i="${i}" role="img" aria-label="${esc(p.desc)}: ${pct !== null ? `${pct}%` : 'not read'}">${stair}</div>
      <div class="g-scale" aria-hidden="true"><span>0</span><span>80</span><span>100%</span></div>
      <div class="g-foot"><span class="g-raw">${raw}</span><span class="g-chip">${LEVEL_CHIP[lv]}</span></div></div>`;
  }).join('');
  // Fill the staircase on the next frame so the steps ink in one after another.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    pads.forEach((p, i) => {
      const n = p.complete && p.percent !== null ? Math.round(Math.min(100, p.percent) / (100 / STEPS)) : 0;
      box.querySelectorAll(`.stair[data-i="${i}"] i`).forEach((el, k) => el.classList.toggle('f', k < n));
    });
  }));

  if (!values) { $('hero-sub').textContent = `Counters for ${model.name}. Read the printer to see how full they are.`; return; }
  const read = pads.filter((p) => p.complete && p.percent !== null);
  const worst = read.length ? Math.max(...read.map((p) => p.percent)) : null;
  $('hero-sub').textContent = worst === null ? `${model.name}: counters not read.` : `${model.name}: fullest pad at ${worst}%.`;
  if (worst !== null && worst >= 100)
    $('pad-alert').innerHTML = '<div class="note err"><strong>A pad counter has reached its limit.</strong> The printer stops with a service request. Resetting the counter lets it print again, but the pads themselves are soaked: replace them or fit an external waste-ink tank.</div>';
  else if (worst !== null && worst >= 80)
    $('pad-alert').innerHTML = '<div class="note"><strong>Getting close.</strong> Plan for new pads or an external waste-ink tank before resetting the counter.</div>';
}

const STATE_KIND = { IDLE: 'ok', ERROR: 'bad', 'SELF PRINTING': 'busy', BUSY: 'busy', PRINTING: 'busy', CLEANING: 'busy', 'NOZZLE CHECK': 'busy', CHARGING: 'busy', WAITING: 'busy' };
function renderStatus(res) {
  const s = res?.status;
  if (!s || !s.valid) {
    $('status-tiles').innerHTML = `<div class="placeholder">${res && res.handshake ? 'The status report did not come back or could not be parsed.' : 'Not read yet.'}</div>`;
    return;
  }
  const tile = (k, v, cls = '', mono = false, dot = false) =>
    `<div class="tile ${cls}"><div class="k">${k}</div><div class="v${mono ? ' mono' : ''}">${dot ? '<span class="sd"></span>' : ''}${v}</div></div>`;
  const serial = res.info && res.info.serial ? res.info.serial : s.serial;
  // The printer reports the box's free space: 100 is a new box, 0 a full one (upstream #79).
  const mb = s.maintenanceBox;
  const boxText = (b) => (b.level === 0 ? 'Full' : b.level !== null ? `${b.level}% free` : esc(b.status));
  $('status-tiles').innerHTML = `<div class="tiles">
    ${tile('State', esc(s.state ?? 'unknown'), STATE_KIND[s.state] || '', false, true)}
    ${tile('Error', s.errorCode !== null ? `${esc(s.error)} <span class="muted mono" style="font-weight:400">0x${hex2(s.errorCode)}</span>` : 'None', s.errorCode !== null ? 'bad' : '')}
    ${serial ? tile('Serial', esc(serial), '', true) : ''}
    ${res.firmware ? tile('Firmware', esc(res.firmware), '', true) : ''}
    ${mb ? tile('Maintenance box', boxText(mb), mb.level === 0 ? 'bad' : '') : ''}
    ${s.cleaningSeconds !== null ? tile('Cleaning time', `${s.cleaningSeconds} s`) : ''}
  </div>${s.errorCode === 16 || s.errorCode === 44 ? '<div class="note err">The printer reports a waste-pad error (SERVICE REQUEST / CARTRIDGE OVERFLOW).</div>' : ''}`;
}

const INK_COLOR = {
  Black: 'var(--ink-black)', 'Light Black': '#6b7078', Gray: '#8a8f96', 'Light Gray': '#b4b8bd',
  Cyan: '#00a3e0', 'Light Cyan': '#6fd0f2', Magenta: '#e0218a', 'Light Magenta': '#f27ab8',
  Yellow: '#f6c700', 'Dark Yellow': '#c9a000', Red: '#e0302b', Blue: '#2f5bd8', Orange: '#f28a1c', 'Gloss Optimizer': '#d8dde3',
};
function renderInks(res) {
  const inks = res?.status?.valid ? res.status.inks : null;
  if (!inks || !inks.length) {
    $('inks').innerHTML = `<div class="placeholder">${res && res.handshake ? 'The printer did not report ink levels.' : 'Not read yet.'}</div>`;
    return;
  }
  $('inks').innerHTML = `<div class="swatches">${inks.map((k, i) => {
    const lv = k.level;
    const cls = lv === null ? '' : lv <= 5 ? 'empty' : lv <= 20 ? 'low' : '';
    return `<div class="swatch ${cls}" title="${esc(k.color)}: ${lv !== null ? `${lv}%` : esc(k.status)}">
      <div class="s-box"><div class="s-fill" data-i="${i}" style="--ic:${INK_COLOR[k.color] || 'var(--muted)'}"></div></div>
      <div class="s-name">${esc(k.color)}</div>
      <div class="s-pct">${lv !== null ? `${lv}%` : `<span class="muted">${esc(k.status)}</span>`}${cls ? ` <span class="s-flag">${cls === 'empty' ? 'Refill' : 'Low'}</span>` : ''}</div></div>`;
  }).join('')}</div>`;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    inks.forEach((k, i) => {
      const el = $('inks').querySelector(`.s-fill[data-i="${i}"]`);
      if (el) el.style.height = `${k.level ?? 0}%`;
    });
  }));
}

// Before -> after bars for a reset or a maintenance run. rows: [{desc, before, after, max}]
function compareHtml(rows) {
  const fmt = (p, v) => (p !== null ? `${p.toFixed(p > 0 && p < 10 ? 1 : 0)}%` : v === null ? '?' : String(v));
  return `<div style="margin-top:14px">${rows.map((r) => {
    const pb = r.before === null || !r.max ? null : (100 * r.before) / r.max;
    const pa = r.after === null || !r.max ? null : (100 * r.after) / r.max;
    const d = r.before !== null && r.after !== null ? r.after - r.before : null;
    const delta = d === null ? '' : `<span class="delta ${d < 0 ? 'down' : d > 0 ? 'up' : 'flat'}">${d > 0 ? '+' : ''}${d.toLocaleString()}</span>`;
    return `<div class="cmp"><div class="cmp-head"><span>${esc(r.desc)}</span>
        <span class="vals">${fmt(pb, r.before)} → <b>${fmt(pa, r.after)}</b>${delta}</span></div>
      <div class="cmp-bar"><span class="b" style="width:${Math.min(100, pb ?? 0)}%"></span><span class="a" style="width:${Math.min(100, pa ?? 0)}%"></span></div></div>`;
  }).join('')}</div>`;
}

// ------------------------------------------------------------------ maintenance (UI state)

function maintenanceRequest() {
  const action = $('mt-action').value;
  return {
    action,
    level: action === ACTIONS.clean ? $('mt-level').value || 'normal' : 'normal',
    group: action === ACTIONS.clean ? $('mt-group').value : 'all',
    nozzleVariant: $('mt-alt').checked ? 1 : 0,
    remoteOnly: $('mt-remote').checked,
  };
}

const ROUTE_TEXT = {
  factory: 'Goes as the printer\'s own maintenance command (0x84) at the database\'s level byte. If the printer refuses it with NA, it goes once more as print data.',
  remote: 'Goes as print data (ESC/P2 remote mode): the printer\'s own cleaning at its normal level. The printer may not answer while it works.',
  factory_print: 'Goes as the printer\'s own command inside a print job.',
};

function updateMaintenance() {
  const model = resolveModel(db, $('model').value);
  const action = $('mt-action').value;
  const isClean = action === ACTIONS.clean;
  $('mt-level-row').classList.toggle('hidden', !isClean);
  $('mt-group-row').classList.toggle('hidden', !isClean);
  $('mt-alt-row').classList.toggle('hidden', action !== ACTIONS.nozzle);
  $('mt-remote-row').classList.toggle('hidden', action === ACTIONS.nozzle);

  if (isClean) {
    const keep = $('mt-level').value;
    const levels = cleaningLevels(model, $('mt-group').value);
    $('mt-level').innerHTML = levels.map((l) => `<option value="${l}">${l[0].toUpperCase() + l.slice(1)}</option>`).join('');
    $('mt-level').value = levels.includes(keep) ? keep : 'normal';
  }

  const req = maintenanceRequest();
  const r = routeFor(model, req);
  $('mt-route').textContent = r.route ? ROUTE_TEXT[r.route] : r.why;
  // A one-group cleaning with no factory byte for that group goes as print data
  // ("CH" with a group byte), which an L3210 ignored. "All" takes the factory route.
  const groupAlone = isClean && req.group !== 'all';
  const allIsFactory = groupAlone && !req.remoteOnly && routeFor(model, { ...req, group: 'all', level: 'normal' }).route === 'factory';
  $('mt-group-note').classList.toggle('hidden', !(groupAlone && r.route !== 'factory' && allIsFactory));
  $('mt-run').disabled = busy || !device || !lastGood || !r.route || lastGood.iface !== $('iface').value;
}
for (const id of ['mt-action', 'mt-level', 'mt-group', 'mt-alt', 'mt-remote']) $(id).addEventListener('change', updateMaintenance);
$('mt-use-all').addEventListener('click', () => { $('mt-group').value = 'all'; updateMaintenance(); $('mt-group').focus(); });
$('model').addEventListener('change', async () => {
  const name = $('model').value;
  await ensureModel(name);
  if ($('model').value !== name) return; // picked something else while this one loaded
  const model = resolveModel(db, name);
  renderGauges(model, shownValues && model && shownValues.model === model.name ? shownValues.values : null);
  updateResetButton();
});
$('iface').addEventListener('change', updateResetButton);

// ------------------------------------------------------------------ log

const logLines = [];
function log(level, msg) {
  const line = `[${new Date().toLocaleTimeString()}] ${level.toUpperCase().padEnd(5)} ${msg}`;
  logLines.push(line);
  const div = document.createElement('div');
  div.className = `l-${level}`;
  if (level === 'trace' && !$('trace').checked) div.classList.add('hidden');
  div.textContent = line;
  const box = $('log');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.appendChild(div);
  if (atBottom) box.scrollTop = box.scrollHeight;
}
$('trace').addEventListener('change', (e) => {
  for (const el of $('log').querySelectorAll('.l-trace')) el.classList.toggle('hidden', !e.target.checked);
});
// The tip is both the visible feedback and the live region, so sighted and screen reader users get the
// same message. The clipboard can refuse the write, so a failure shows too.
let copyTimer;
$('copylog').addEventListener('click', async () => {
  const tip = $('copylog-tip');
  let ok = true;
  try { await navigator.clipboard.writeText(logLines.join('\n')); } catch { ok = false; }
  clearTimeout(copyTimer);
  tip.textContent = '';
  tip.classList.toggle('bad', !ok);
  requestAnimationFrame(() => { tip.textContent = ok ? 'Copied' : 'Copy failed'; });
  copyTimer = setTimeout(() => { tip.textContent = ''; }, 2000);
});
$('clearlog').addEventListener('click', () => { logLines.length = 0; $('log').textContent = ''; });

// ------------------------------------------------------------------ database

async function loadDatabase() {
  try {
    // The preload tag names the file: data/database.json in the source, the hashed index in the build.
    const url = document.getElementById('db-preload')?.getAttribute('href') || 'data/database.json';
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const json = await r.json();
    if (Array.isArray(json.models)) {
      // Split database (built site): names only; each model's data loads when it's picked.
      allNames = json.models;
      modelBase = new URL(json.base, r.url);
      db = { models: {} };
    } else {
      db = json;
      // Nothing is readable without a read key, unless it's read in JIG mode.
      allNames = modelNames(db).filter((n) => { const m = resolveModel(db, n); return m && (m.rkey || m.jig); });
    }
    $('dbinfo').textContent = `${allNames.length} models in database`;
  } catch (e) {
    db = { models: {} };
    allNames = [];
    $('dbinfo').textContent = 'Printer database not loaded';
    $('detect').textContent = 'The printer database could not be loaded, so no models are available. Check your connection and reload the page.';
    log('error', `Could not load the printer database (${e.message}).`);
  }
  const sel = $('model');
  sel.innerHTML = '<option value="" disabled>Select your printer model…</option>';
  for (const name of allNames.toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
    const opt = document.createElement('option');
    opt.value = name; opt.textContent = name;
    sel.appendChild(opt);
  }
  sel.value = ''; // no default: picked from the printer's USB name on connect, or by hand
  renderGauges(null, null);
  updateResetButton(); // fills the cleaning levels, route text and reset checklist for the model
}

// Makes sure db.models holds `name`'s data. A no-op for the unbuilt source, where everything is
// loaded already. Returns false (and says why) when the model's file can't be loaded.
async function ensureModel(name) {
  if (!name || db.models[name]) return !!name;
  const i = allNames.indexOf(name);
  if (!modelBase || i < 0) return false;
  if (!modelLoads.has(name)) {
    modelLoads.set(name, (async () => {
      const r = await fetch(new URL(`${i}.json`, modelBase));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const raw = await r.json();
      // The file must be the model that was asked for: a mix-up here would read or write with another model's addresses.
      if (raw.name !== name) throw new Error(`file ${i}.json holds "${raw.name}", not "${name}"`);
      db.models[name] = raw;
    })());
  }
  try {
    await modelLoads.get(name);
    return true;
  } catch (e) {
    modelLoads.delete(name); // let a later pick try again
    $('detect').textContent = `Couldn't load the data for ${name}. Check your connection and pick the model again.`;
    log('error', `Could not load model data for ${name} (${e.message}).`);
    return false;
  }
}

// Placeholder for the interface menu while no printer is connected.
function clearInterfaces() {
  $('iface').innerHTML = '<option value="">Connect a printer first</option>';
  $('iface').disabled = true;
}
clearInterfaces();

// ------------------------------------------------------------------ device

function renderInterfaces() {
  ifaces = describeInterfaces(device);
  const rows = ifaces.map((i) => `<tr>
      <td>${i.interfaceNumber}${i.alternateSetting ? `.${i.alternateSetting}` : ''}</td>
      <td>${i.className} <span class="muted mono">${hex2(i.interfaceClass)}/${hex2(i.interfaceSubclass)}/${hex2(i.interfaceProtocol)}</span></td>
      <td class="mono">${i.epOut !== undefined ? `OUT 0x${hex2(i.epOut)}` : '-'} ${i.epIn !== undefined ? `IN 0x${hex2(0x80 | i.epIn)}` : ''}</td>
      <td>${i.usable ? '<span class="badge ok">candidate</span>' : '<span class="badge">skip</span>'}</td></tr>`).join('');
  $('ifaces').innerHTML = `<table><thead><tr><th>Interface</th><th>Class</th><th>Bulk endpoints</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  $('ifacewrap').classList.remove('hidden');

  const sel = $('iface');
  sel.textContent = '';
  sel.disabled = false;
  const candidates = ifaces.filter((i) => i.usable)
    // Plain/bidirectional printer class first, IPP-over-USB last.
    .sort((a, b) => rank(a) - rank(b));
  for (const i of candidates) {
    const opt = document.createElement('option');
    opt.value = String(ifaces.indexOf(i));
    opt.textContent = `#${i.interfaceNumber}${i.alternateSetting ? '.' + i.alternateSetting : ''} - ${i.className}`;
    sel.appendChild(opt);
  }
  if (!candidates.length) log('error', 'No printer-class or vendor-specific interface with bulk IN/OUT endpoints.');
  $('read').disabled = !candidates.length;
}
const rank = (i) => (i.interfaceClass === 0x07 ? (i.interfaceProtocol === 0x04 ? 2 : 0) : 1);
const hex2 = (n) => (n ?? 0).toString(16).padStart(2, '0');

async function useDevice(d) {
  device = d;
  $('devname').textContent = `${d.manufacturerName || 'Epson'} ${d.productName || ''}`.trim();
  $('devsub').textContent = `VID ${d.vendorId.toString(16).padStart(4, '0')} · PID ${d.productId.toString(16).padStart(4, '0')}${d.serialNumber ? ` · ${d.serialNumber}` : ''}`;
  log('info', `Selected ${d.productName || 'device'} (PID 0x${d.productId.toString(16)}, serial ${d.serialNumber || 'n/a'})`);
  renderInterfaces();
  $('driverhelp').classList.add('hidden');
  const guess = matchModel(allNames, d.productName);
  if (guess && [...$('model').options].some((o) => o.value === guess)) {
    $('model').value = guess;
    await ensureModel(guess);
    $('detect').textContent = `Model picked from the USB product name "${d.productName}": ${guess}. Change it if that's wrong.`;
    renderGauges(resolveModel(db, guess), null);
  } else if (!$('model').value) {
    $('detect').textContent = `Couldn't tell the model from the USB name "${d.productName || 'unknown'}". Select it from the Model list.`;
  }
  updateResetButton();
}

$('connect').addEventListener('click', async () => {
  try {
    const d = await navigator.usb.requestDevice({ filters: [{ vendorId: EPSON_VID }] });
    await useDevice(d);
  } catch (e) {
    if (e.name !== 'NotFoundError') log('error', `requestDevice: ${e.message}`);
  }
});

// ------------------------------------------------------------------ read

$('read').addEventListener('click', async () => {
  if (busy || !device) return;
  const iface = ifaces[Number($('iface').value)];
  if (!(await ensureModel($('model').value))) return;
  const model = resolveModel(db, $('model').value);
  if (!iface || !model) return;

  busy = true;
  $('read').disabled = true;
  updateChrome();
  $('results').textContent = '';
  const transport = new WebUsbTransport(device, iface, log);
  try {
    log('info', `Claiming interface ${iface.interfaceNumber} (${iface.className})...`);
    try {
      await transport.claim();
    } catch (e) {
      log('error', `Could not open/claim interface ${iface.interfaceNumber}: ${e.name}: ${e.message}`);
      showDriverHelp(iface, e);
      return;
    }
    log('info', 'Interface claimed.');

    if (iface.interfaceClass === 0x07) {
      const id = await transport.deviceId();
      if (id) {
        log('info', `IEEE 1284 device ID: ${id}`);
        const m = matchModel(allNames, id);
        const mdl = /MDL:([^;]+)/.exec(id)?.[1] || id;
        $('detect').textContent = m
          ? `Printer reports "${mdl}" -> database model ${m}.${m !== model.name ? ` You selected ${model.name}; reading with ${model.name} anyway.` : ''}`
          : `Printer reports "${mdl}", which matches no database model.`;
      }
    }

    const t0 = performance.now();
    const res = await readPrinter(transport, model, log, (i, n, addr) => {
      $('progress').textContent = i < n ? `Reading EEPROM ${i + 1}/${n} (address ${addr})…` : '';
    }, null, { info: true });
    log('info', `Done in ${((performance.now() - t0) / 1000).toFixed(1)} s.`);
    renderResults(model, res);
    renderStatus(res);
    renderInks(res);
    if (res.handshake) renderGauges(model, res.values);
    lastGood = res.handshake ? { model: model.name, iface: $('iface').value } : null;
  } catch (e) {
    log('error', `${e.name}: ${e.message}`);
  } finally {
    $('progress').textContent = '';
    await transport.close();
    busy = false;
    $('read').disabled = false;
    updateResetButton();
  }
});

// ------------------------------------------------------------------ reset

// While a reset or maintenance run talks to the printer: keep the screen on
// (a phone that sleeps can suspend the page mid-write) and ask before the tab
// is closed or reloaded. Returns the function that lifts both.
function guardWork() {
  let lock = null, active = true;
  const acquire = async () => {
    try { if (active && 'wakeLock' in navigator && !lock) { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; }); } }
    catch { /* refused (battery saver, hidden tab): the run goes on without it */ }
  };
  // The browser drops the lock when the page is hidden; take it again on return.
  const onVisible = () => { if (document.visibilityState === 'visible') acquire(); };
  const onLeave = (e) => { e.preventDefault(); e.returnValue = ''; };
  document.addEventListener('visibilitychange', onVisible);
  addEventListener('beforeunload', onLeave);
  acquire();
  return () => {
    active = false;
    document.removeEventListener('visibilitychange', onVisible);
    removeEventListener('beforeunload', onLeave);
    lock?.release().catch(() => {});
    lock = null;
  };
}

$('reset').addEventListener('click', async () => {
  if (busy || !device) return;
  const iface = ifaces[Number($('iface').value)];
  if (!(await ensureModel($('model').value))) return;
  const model = resolveModel(db, $('model').value);
  if (!iface || !model) return;

  busy = true;
  const release = guardWork();
  $('read').disabled = true;
  updateResetButton();
  $('resetresults').textContent = '';
  const transport = new WebUsbTransport(device, iface, log);
  let out = null;
  try {
    try {
      await transport.claim();
    } catch (e) {
      log('error', `Could not open/claim interface ${iface.interfaceNumber}: ${e.name}: ${e.message}`);
      showDriverHelp(iface, e);
      return;
    }

    // What the printer says it is; the reset refuses a mismatch.
    let detectedModel = null;
    if (iface.interfaceClass === 0x07) {
      const id = await transport.deviceId();
      if (id) detectedModel = matchModel(allNames, id);
      log('info', `Printer identifies as ${detectedModel || 'nothing in the database'}${id ? ` (${/MDL:([^;]+)/.exec(id)?.[1] || id})` : ''}.`);
    }

    const stageText = { preflight: 'Preflight read', write: 'Writing', verify: 'Verifying' };
    out = await resetWastePads(transport, model, {
      detectedModel,
      onBlocker: (b) => askDialog({
        title: `The printer reports: ${b.error}`,
        html: `<p>${esc(b.explanation)}</p><p>Continuing anyway usually gets the write refused, and can leave it half done.</p>`,
        okLabel: 'Continue anyway', danger: true,
      }),
      confirm: async ({ writes, before }) => {
        const ok = await askDialog({
          title: `Reset waste pads on ${model.name}?`,
          html: confirmHtml(model, writes, before),
          okLabel: `Write ${writes.length} bytes`, danger: true,
          checkText: 'I understand this changes the printer\'s EEPROM, and that the physical pads are not emptied.',
        });
        // Save the old values after the yes and before the first write (as upstream EWR does),
        // so a tab that closes mid-reset still leaves the backup behind.
        if (ok) {
          downloadBackup(model, { before, plan: writes });
          log('info', 'Backup of the old values downloaded before the first write.');
        }
        return ok;
      },
    }, log, (stage, i, n) => {
      $('resetprogress').textContent = i < n ? `${stageText[stage]} ${i + 1}/${n}…` : '';
    });
    renderReset(model, out);
  } catch (e) {
    log('error', `${e.name}: ${e.message}`);
    $('resetresults').innerHTML = `<div class="note err">${esc(e.message)}</div>`;
  } finally {
    $('resetprogress').textContent = '';
    await transport.close();
    release();
    busy = false;
    $('read').disabled = false;
    lastGood = null; // read again before another reset
    updateResetButton();
  }
});

function padRows(model, values) {
  return counterSpecs(model).map((c) => evaluateCounter(c, values))
    .map((p) => `<tr><td>${esc(p.desc)}</td><td>${p.complete ? `${p.value} / ${p.max || '?'}${p.percent !== null ? ` (${p.percent}%)` : ''}` : 'not read'}</td></tr>`).join('');
}

function confirmHtml(model, writes, before) {
  const rows = writes.map((w) => {
    const cur = before.values.get(w.addr);
    return `<tr><td class="mono">${w.addr}</td><td class="mono">${cur === null || cur === undefined ? '?' : cur}</td><td class="mono">${w.value}</td><td class="muted">${esc(w.group)}</td></tr>`;
  }).join('');
  const s = before.status;
  return `
    <p style="margin-top:0">Printer state: <strong>${esc(s.state || '?')}</strong>, error: <strong>${s.error ? esc(s.error) : 'none'}</strong>.</p>
    <table><thead><tr><th>Counter</th><th>Now</th></tr></thead><tbody>${padRows(model, before.values)}</tbody></table>
    <details style="margin:10px 0"><summary>The ${writes.length} EEPROM writes</summary>
      <div class="tablewrap"><table><thead><tr><th>Address</th><th>Now</th><th>New</th><th>Group</th></tr></thead><tbody>${rows}</tbody></table></div>
    </details>
    <div class="note">Pressing <b>Write</b> first downloads a backup of the current values, then writes.
      The counter tracks how much ink went into the pads. Resetting it doesn't empty them: a printer near 100% has soaked pads that can leak.</div>`;
}

function renderReset(model, out) {
  const parts = [];
  const v = out.verification;
  const clean = out.phase === 'done' && out.ok && v?.ran && !v.unread;
  const altNote = out.alternateKeyUsed ? ' The printer took the alternate write keyword (wkey1), not the primary one: worth reporting upstream.' : '';
  if (out.phase === 'done' && !out.ok) {
    // 'done' is not success: the read-back disagrees.
    parts.push(`<div class="note err"><strong>Reset not applied.</strong> ${esc(out.error)} Power-cycle the printer and read it again.</div>`);
  } else if (out.phase === 'done') {
    parts.push(clean
      ? `<div class="note ok"><strong>Reset done and verified.</strong> ${out.writes.verified}/${out.writes.total} writes confirmed by the printer${out.committed === false ? ', but the commit step did not complete' : ''}. Every byte reads back as its reset value.${altNote}</div>`
      : `<div class="note">Writes confirmed (${out.writes.verified}/${out.writes.total})${v?.ran ? `, but ${v.unread} byte(s) did not answer the read-back` : ', but the read-back could not run'}.${altNote}</div>`);
    // The printer only settles on the new values after a restart, so the job isn't finished yet.
    parts.push(`<div class="next-steps"><strong>Finish the reset</strong><ol>
      <li>Turn the printer off with its <b>power button</b> (not by pulling the plug) and wait until it's fully off.</li>
      <li>Turn it back on and wait until it's ready.</li>
      <li>Press <b>Read printer</b> again and check the counters stayed at the new values. This page reconnects to the printer on its own; if it doesn't, press <em>Choose Epson printer</em>.</li>
    </ol></div>`);
  } else {
    parts.push(`<div class="note ${out.writes && out.writes.verified ? 'err' : ''}">${esc(out.error || 'Reset did not run.')}</div>`);
  }
  if (out.before?.handshake && out.after?.handshake) {
    parts.push(compareHtml(counterSpecs(model).map((c) => {
      const b = evaluateCounter(c, out.before.values), a = evaluateCounter(c, out.after.values);
      return { desc: c.desc, max: c.max, before: b.complete ? b.value : null, after: a.complete ? a.value : null };
    })));
    renderGauges(model, out.after.values); // the hero gauges drain to the new values
  }
  $('resetresults').innerHTML = parts.join('');
  if (out.before?.handshake) {
    const btn = document.createElement('button');
    btn.className = 'secondary';
    btn.style.marginTop = '12px';
    // After a confirmed reset the backup was already saved at the confirmation; this one adds the new values.
    btn.textContent = out.writes ? 'Download backup again (old and new values)' : 'Download backup of the current values';
    btn.addEventListener('click', () => downloadBackup(model, out));
    $('resetresults').appendChild(btn);
  }
}

function downloadBackup(model, out) {
  const data = {
    tool: 'EWR WebUSB Reader', model: model.name, saved: new Date().toISOString(),
    serial: out.before.status?.serial || null,
    before: [...out.before.values].map(([address, value]) => ({ address, value })),
    after: out.after ? [...out.after.values].map(([address, value]) => ({ address, value })) : null,
    plan: out.plan,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `ewr-backup-${model.name}-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function askDialog({ title, html, okLabel, danger = false, checkText = null }) {
  return new Promise((resolve) => {
    const dlg = $('dlg');
    $('dlg-title').textContent = title;
    $('dlg-body').innerHTML = html;
    $('dlg-ok').textContent = okLabel;
    $('dlg-ok').className = danger ? 'danger' : '';
    const check = $('dlg-check');
    check.checked = false;
    $('dlg-checkrow').classList.toggle('hidden', !checkText);
    $('dlg-checktext').textContent = checkText || '';
    $('dlg-ok').disabled = !!checkText;
    check.onchange = () => { $('dlg-ok').disabled = !check.checked; };
    dlg.onclose = () => resolve(dlg.returnValue === 'ok');
    dlg.returnValue = '';
    dlg.showModal();
    $('dlg-cancel').focus();
  });
}

// The database's counter keys in a person's words (upstream cli/maintenance.cpp, InfoCounterLabel).
// Any other key reads as its own words, minus "_counter": "total_print_cd_r_counter" -> "Total print cd r".
const INFO_LABELS = {
  total_print_page_counter: 'Pages printed',
  total_print_pass_counter: 'Print passes',
  total_print_page_counter_duplex: 'Pages printed, both sides',
  total_scan_counter: 'Pages scanned',
  total_scan_counter_adf: 'Pages scanned from the feeder',
  manual_cleaning_counter: 'Head cleanings (manual)',
  timer_cleaning_counter: 'Head cleanings (automatic)',
  power_cleaning_counter: 'Power cleanings',
  ink_replacement_cleaning_counter: 'Cleanings after an ink change',
  maintenance_box_replacement_counter: 'Maintenance box changes',
  total_print_cd_r_counter: 'CDs/DVDs printed',
  maintenance_required_level_main: "Main pad's trip level",
  maintenance_required_level_platen: "Borderless pad's trip level",
};

function renderResults(model, res) {
  const out = [];
  if (res.error) out.push(`<div class="note err">${esc(res.error)}</div>`);

  // Status, inks and pad gauges have their own cards (renderStatus / renderInks / renderGauges).
  if (res.handshake) {
    if (res.info && (res.info.counters.length || res.info.fatal.length)) {
      const label = (k) => INFO_LABELS[k] || k.replace('_counter', '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
      const counters = res.info.counters.map((c) => `<dt>${esc(label(c.key))}</dt><dd>${c.value === null ? '<span class="muted">not read</span>' : c.value.toLocaleString()}</dd>`).join('');
      // Slot 1 is the most recent; code 0 means nothing was logged there.
      const kinds = [...new Set(res.info.fatal.map((f) => f.kind))];
      const fatal = kinds.map((k) => {
        const codes = res.info.fatal.filter((f) => f.kind === k).sort((a, b) => a.slot - b.slot)
          .map((f) => (f.code === null ? '?' : f.code === 0 ? '—' : `0x${f.code.toString(16).toUpperCase().padStart(2, '0')}`));
        return `<dt>Last ${esc(k)} errors</dt><dd class="mono">${codes.join(' ')}</dd>`;
      }).join('');
      out.push(`<div class="card-head"><h2>Printer info</h2>${res.info.serialSource === 'eeprom' ? '<span class="muted" style="font-size:12px">Serial read from EEPROM</span>' : ''}</div><dl class="kv">${counters}${fatal}</dl>
        ${fatal ? '<p class="muted" style="margin:8px 0 0;font-size:13px">Fatal error log: newest first, — means the slot is empty.</p>' : ''}`);
    }

    const rows = [...res.values.entries()].map(([a, v]) => {
      const ans = res.answers[a];
      return `<tr><td class="mono">${a} (0x${a.toString(16).padStart(3, '0')})</td><td class="mono">${v === null ? `<span class="muted">${ans.kind}</span>` : `0x${hex2(v)} (${v})`}</td></tr>`;
    }).join('');
    out.push(`<details style="margin-top:12px"><summary>Raw EEPROM bytes (${res.values.size})</summary>
      <div class="tablewrap"><table><thead><tr><th>Address</th><th>Value</th></tr></thead><tbody>${rows}</tbody></table></div></details>`);

    const read = [...res.values.values()].filter((v) => v !== null).length;
    out.push(`<div class="note ${read === res.values.size ? 'ok' : ''}">Read ${read} of ${res.values.size} EEPROM bytes. Nothing was written.</div>`);
  }
  $('results').innerHTML = out.join('');
}

// ------------------------------------------------------------------ maintenance (run)

let stopWatching = false;
$('mt-stop').addEventListener('click', () => { stopWatching = true; $('mt-stop').disabled = true; });

function maintenanceWarning(req) {
  if (req.action === ACTIONS.nozzle) return { html: '<p>Load plain paper: the printer prints one page.</p>', check: null };
  if (req.action === ACTIONS.power)
    return {
      html: '<div class="note err" style="margin:0">A power cleaning (ink charge) uses a large amount of ink, on some models a good part of a cartridge, and fills the waste ink pads quickly. Run it only when normal cleanings did not clear the nozzles.</div>',
      check: 'I understand this uses a lot of ink and fills the waste pads',
    };
  if (req.level === 'strong')
    return {
      html: '<div class="note" style="margin:0">A strong cleaning uses several times the ink of a normal one, and that ink goes into the waste ink pads: on an L3060 one strong cleaning added as much to the pad counter as nine normal ones. Try a normal cleaning first.</div>',
      check: 'Run the strong cleaning anyway',
    };
  return { html: '<p>A cleaning uses ink, and the ink it uses goes into the waste ink pads.</p>', check: null };
}

const MT_LABEL = { 'nozzle-check': 'Nozzle check', 'head-clean': 'Head cleaning', 'power-clean': 'Power cleaning' };

$('mt-run').addEventListener('click', async () => {
  if (busy || !device) return;
  const iface = ifaces[Number($('iface').value)];
  await ensureModel($('model').value);
  const model = resolveModel(db, $('model').value);
  if (!iface) return;
  const req = maintenanceRequest();

  busy = true;
  const release = guardWork();
  stopWatching = false;
  $('read').disabled = true;
  updateChrome();
  updateResetButton();
  $('mt-results').textContent = '';
  const transport = new WebUsbTransport(device, iface, log);
  try {
    try {
      await transport.claim();
    } catch (e) {
      log('error', `Could not open/claim interface ${iface.interfaceNumber}: ${e.name}: ${e.message}`);
      showDriverHelp(iface, e);
      return;
    }

    const out = await runMaintenance(transport, model, req, {
      onBlocker: (b) => askDialog({
        title: `The printer reports: ${b.error}`,
        html: `<p>${esc(b.explanation)}</p><p>Going ahead anyway usually gets the command ignored, or worse.</p>`,
        okLabel: 'Continue anyway', danger: true, checkText: 'I understand, continue',
      }),
      confirm: ({ route, before }) => {
        const w = maintenanceWarning(req);
        const s = before.status;
        const lvl = req.action === ACTIONS.clean ? ` (${req.level}${req.group !== 'all' ? `, ${req.group} nozzles` : ''})` : '';
        return askDialog({
          title: `${MT_LABEL[req.action]}${lvl} on ${model ? model.name : 'this printer'}?`,
          html: `<p style="margin-top:0">Printer state: <strong>${esc(s.state || '?')}</strong>, error: <strong>${s.error ? esc(s.error) : 'none'}</strong>.</p>
            ${before.values && before.values.size ? `<table><thead><tr><th>Counter</th><th>Now</th></tr></thead><tbody>${padRows(model, before.values)}</tbody></table>` : ''}
            ${w.html}<p class="muted">${esc(ROUTE_TEXT[route] || '')} It is sent once; the page then watches the printer until it is idle again.</p>`,
          okLabel: req.action === ACTIONS.nozzle ? 'Print' : req.action === ACTIONS.power ? 'Run the power cleaning' : 'Clean the print head',
          danger: req.action === ACTIONS.power || req.level === 'strong',
          checkText: w.check,
        }).then((ok) => {
          if (ok) { $('mt-stop').classList.remove('hidden'); $('mt-stop').disabled = false; }
          return ok;
        });
      },
      onProgress: (text) => { $('mt-progress').textContent = text; },
      stopWatching: () => stopWatching,
    }, log);
    renderMaintenance(req, out);
  } catch (e) {
    log('error', `${e.name}: ${e.message}`);
    $('mt-results').innerHTML = `<div class="note err">${esc(e.message)}</div>`;
  } finally {
    $('mt-progress').textContent = '';
    $('mt-stop').classList.add('hidden');
    await transport.close();
    release();
    busy = false;
    $('read').disabled = false;
    updateResetButton();
  }
});

function renderMaintenance(req, out) {
  const parts = [];
  const name = MT_LABEL[req.action];
  const via = out.fallbackFrom ? ` The printer refused its own command (${esc(out.reply)}), so it went as print data instead.` : '';
  if (out.phase === 'done') {
    parts.push(`<div class="note ok"><strong>${name} finished</strong> after ${out.seconds} s.${out.silentWhileWorking ? ' The printer didn\'t answer while it worked, so it was only seen idle again afterwards.' : ''}${via}
      ${req.action === ACTIONS.nozzle ? ' Check the printed pattern: gaps in a block mean those nozzles need a cleaning.' : ' Print a nozzle check to see whether it helped.'}</div>`);
  } else if (out.phase === 'aborted') {
    parts.push(`<div class="note">${esc(out.error)}</div>`);
  } else {
    parts.push(`<div class="note err"><strong>${name}: ${esc(out.phase.replace(/_/g, ' '))}.</strong> ${esc(out.error || '')}${via}</div>`);
  }
  if (out.padDeltas.length) parts.push(compareHtml(out.padDeltas));
  $('mt-results').innerHTML = parts.join('');
}

const WIN_TOOLS_URL = 'https://github.com/tanojericko/ewr-webusb/releases/latest/download/ewr-windows-tools.zip';

function showDriverHelp(iface, e) {
  const box = $('driverhelp');
  const winText = `
    <p style="margin:0"><strong>Windows has the printer interface locked to its own driver.</strong>
    Chrome on Windows can only open USB interfaces that use the <code>WinUSB</code> driver. The printer's interface
    (#${iface.interfaceNumber}) normally uses <code>usbprint.sys</code>, which keeps Chrome out.</p>
    <ol>
      <li>Download <a href="${WIN_TOOLS_URL}">ewr-windows-tools.zip</a> and extract it.</li>
      <li>With the printer plugged in and on, double-click <code>enable-ewr.cmd</code> and allow the admin prompt.
          If it asks which interface, pick <strong>${iface.interfaceNumber}</strong>.</li>
      <li>Unplug and replug the printer, then reload this page.</li>
    </ol>
    <p style="margin:8px 0 0">While switched, <strong>Windows can't print to it</strong>. When you're done, run
    <code>restore-printing.cmd</code> from the same folder to give the printer back to Windows.</p>`;
  box.innerHTML = `<div class="note err">${isWindows ? winText : `Couldn't claim the interface (${esc(e.message)}). Another program may hold it: on Linux run <code>sudo rmmod usblp</code> with the printer plugged in, then refresh this page (reboot or run <code>sudo modprobe usblp</code> to undo); on macOS pause the print queue and quit Epson Status Monitor.`}</div>`;
  box.classList.remove('hidden');
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ------------------------------------------------------------------ browser check

// Best-effort name of the browser, only used to word the warning. Feature detection decides.
function browserName() {
  const ua = navigator.userAgent;
  const brands = (navigator.userAgentData?.brands || []).map((b) => b.brand)
    .filter((b) => !/not.?a.?brand|^chromium$/i.test(b));
  if (brands.length) return { name: brands[0].replace(/^Google /, ''), chromium: true };
  const rules = [
    [/FxiOS|Firefox\//, 'Firefox', false], [/EdgiOS|Edg\//, 'Edge', true], [/OPR\/|OPiOS/, 'Opera', true],
    [/SamsungBrowser/, 'Samsung Internet', true], [/CriOS/, 'Chrome', false], [/Chrome\//, 'Chrome', true],
    [/Safari\//, 'Safari', false],
  ];
  for (const [re, name, chromium] of rules) if (re.test(ua)) return { name, chromium };
  return { name: '', chromium: false };
}

// Why WebUSB is missing, or null when it's there.
function usbProblem() {
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  if (location.protocol === 'file:') return { kind: 'file' };
  if (!window.isSecureContext && !local) return { kind: 'insecure' };
  if ('usb' in navigator) return null;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios) return { kind: 'ios' };
  return { kind: 'browser', ...browserName() };
}

function showCompat(p) {
  const serve = 'Open the tool from its <code>https://</code> web address in Chrome, Edge or Opera.';
  const T = {
    file: ['Open this page from its web address', 'The page was opened straight from a file. Browsers don\'t allow USB access (or loading the printer database) from <code>file://</code> pages.', `<div class="note">${serve}</div>`, false],
    insecure: ['This page needs a secure address', `WebUSB only works on <code>https://</code> pages or <code>http://localhost</code>. This page is on <code>${esc(location.origin)}</code>.`, `<div class="note">${serve}</div>`, false],
    ios: ['iPhone and iPad can\'t connect to USB printers', 'Apple requires every iOS browser, Chrome included, to use Safari\'s engine, and Safari has no WebUSB. Use a computer or an Android phone instead.', '', true],
    browser: [
      `${p.name || 'This browser'} can't connect to USB printers`,
      p.chromium
        ? `${p.name ? esc(p.name) : 'This browser'} is built on Chromium, but WebUSB is switched off in it, either by the browser itself, its version, or a policy set by your organization. Try one of these instead:`
        : 'This page talks to the printer over WebUSB, which only Chromium-based browsers support. Open it in one of these:',
      '', true],
  }[p.kind];
  $('compat-title').textContent = T[0];
  $('compat-why').innerHTML = T[1];
  $('compat-fix').innerHTML = T[2];
  // For file/insecure the browser may already be fine; show the list only if it isn't.
  $('compat-browsers').classList.toggle('hidden', !T[3] && browserName().chromium);
  $('unsupported-title').textContent = $('compat-title').textContent + '.';
  $('unsupported').classList.remove('hidden');
  const dlg = $('compat');
  if (!dlg.open) dlg.showModal();
}

// ------------------------------------------------------------------ safety notice

// Shown once per browser (and again whenever its text changes: bump the version).
const INTRO_KEY = 'ewr-intro-ack-v1';
let introAccepted = false;
try { introAccepted = localStorage.getItem(INTRO_KEY) === '1'; } catch { /* storage blocked: ask every visit */ }

function showIntro(required) {
  const dlg = $('intro');
  $('intro-ack').checked = introAccepted;
  $('intro-ok').disabled = !introAccepted;
  $('intro-ok').textContent = required ? 'Continue' : 'Close';
  dlg.dataset.required = required ? '1' : '';
  // closedby="none" also stops a repeated Escape; the cancel handler below covers browsers without it.
  dlg.closedBy = required ? 'none' : 'closerequest';
  // Highlight the visitor's platform, list it first and open it; the others stay collapsed.
  const ua = navigator.userAgentData?.platform || navigator.userAgent;
  const os = /android/i.test(ua) ? 'android' : /windows/i.test(ua) ? 'windows'
    : /cros|chrome os/i.test(ua) ? 'mac' : /linux|x11/i.test(ua) ? 'linux' : 'mac';
  dlg.querySelectorAll('.platform').forEach((el) => {
    const mine = el.dataset.os === os;
    el.classList.toggle('mine', mine);
    el.style.order = mine ? '-1' : '';
    el.open = mine;
  });
  if (!dlg.open) dlg.showModal();
}
$('intro-ack').addEventListener('change', () => { $('intro-ok').disabled = !$('intro-ack').checked; });
// Escape can't skip the notice while it still has to be accepted.
$('intro').addEventListener('cancel', (ev) => { if ($('intro').dataset.required) ev.preventDefault(); });
$('intro').addEventListener('close', () => {
  if ($('intro').returnValue !== 'ok' || !$('intro-ack').checked) return;
  introAccepted = true;
  try { localStorage.setItem(INTRO_KEY, '1'); } catch { /* storage blocked */ }
  if (usbProblem()) return;
  $('connect').disabled = false;
  $('connect').title = '';
  reconnectKnown();
});

// Reopen a printer this site was already given access to, once the notice is accepted.
let dbReady = null; // set by boot; the model guess needs the real database
async function reconnectKnown() {
  if (!introAccepted || usbProblem()) return;
  await dbReady;
  if (device) return;
  const known = (await navigator.usb.getDevices()).filter((d) => d.vendorId === EPSON_VID);
  if (known.length) await useDevice(known[0]);
}
$('intro-open').addEventListener('click', (ev) => { ev.preventDefault(); showIntro(!introAccepted); });

// ------------------------------------------------------------------ boot

(async function boot() {
  const problem = usbProblem();
  if (problem) {
    $('connect').disabled = true;
    $('connect').title = 'USB access is not available here. See the note on the left.';
    $('compat-open').addEventListener('click', () => showCompat(problem));
    showCompat(problem);
    log('error', `WebUSB unavailable (${problem.kind}${problem.name ? `: ${problem.name}` : ''}).`);
  } else if (!introAccepted) {
    // Compatible browser: the safety notice has to be accepted before connecting.
    $('connect').disabled = true;
    $('connect').title = 'Accept the safety notice first.';
    showIntro(true);
  }
  await (dbReady = loadDatabase());
  if (!problem) {
    navigator.usb.addEventListener('disconnect', (ev) => {
      if (ev.device === device) { log('warn', 'Printer disconnected.'); device = null; lastGood = null; $('read').disabled = true; $('devname').textContent = ''; $('devsub').textContent = ''; clearInterfaces(); $('ifacewrap').classList.add('hidden'); updateResetButton(); }
    });
    // A printer that comes back (e.g. after the power cycle that finishes a reset) is picked up again.
    navigator.usb.addEventListener('connect', async (ev) => {
      if (device || busy || !introAccepted || ev.device.vendorId !== EPSON_VID) return;
      log('info', 'Printer reconnected.');
      await useDevice(ev.device);
    });
    await reconnectKnown();
  }
  if (!problem) log('info', 'Ready. Connect the printer by USB and press "Choose Epson printer".');
})();
