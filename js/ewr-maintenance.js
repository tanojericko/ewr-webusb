// ewr-maintenance.js - nozzle check, head cleaning and power cleaning (ink
// charge) over WebUSB.
//
// Port of src/maintenance.cpp, src/protocol/remote_mode.cpp and the factory
// command builders of src/protocol/ctrl.cpp from RxNaison/Epson-Waste-Reset
// v1.6.0 (Apache-2.0).
//
// None of this writes the EEPROM, but all of it acts on the printer: a
// cleaning uses ink and fills the waste pads. So it runs the way a reset
// does: preflight, gates, one confirmation, the command exactly once, then
// the printer's own status says whether it ran.

import {
  D4Session, readPrinter, parseStatus, findPlainStatus, counterSpecs, evaluateCounter, printable, sleep, hex,
  LEAVE_PACKET_MODE,
} from './ewr-core.js';

const CMD_CLEAN = 0x84;
const STATE_IDLE = 0x04;
const ERR_SERVICE_REQUEST = 0x10;
const ERR_CARTRIDGE_OVERFLOW = 0x2c;
const ERR_INK_OUT = 0x05;
const ERR_PAPER_OUT = 0x06;
const SILENT_POLLS_ALLOWED = 3; // three silent polls in a row: gone, not busy

export const ACTIONS = { nozzle: 'nozzle-check', clean: 'head-clean', power: 'power-clean' };

// ---------------------------------------------------------------- packets

const ascii = (s) => Array.from(s, (c) => c.charCodeAt(0));

// Read key, action, its two check bytes, payload (upstream ctrl::FactoryBody).
export function factoryBody(rkey, action, payload) {
  return [rkey & 0xff, (rkey >> 8) & 0xff, action, ~action & 0xff, ((action >> 1) & 0x7f) | ((action << 7) & 0x80), ...payload];
}

// '||' + LE length + body, the EPSON-CTRL form (upstream ctrl::FactoryPacket
// without the D4 framing, which D4Session adds).
export function factoryCommand(rkey, action, payload) {
  const body = factoryBody(rkey, action, payload);
  return [0x7c, 0x7c, body.length & 0xff, (body.length >> 8) & 0xff, ...body];
}

// ESC/P2 remote mode: maintenance commands taken as print data.
// The EJL exit with five spaces: leaves IEEE 1284.4 packet mode.
export { LEAVE_PACKET_MODE }; // shared with the JIG session in ewr-core.js
const ENTER_REMOTE = [0x1b, 0x40, 0x1b, 0x28, 0x52, 0x08, 0x00, 0x00, ...ascii('REMOTE1')]; // ESC @, ESC ( R 8 0 NUL "REMOTE1"
const LEAVE_REMOTE = [0x1b, 0x00, 0x00, 0x00];

export function remoteCommand(a, b, params) { return [a.charCodeAt(0), b.charCodeAt(0), params.length & 0xff, (params.length >> 8) & 0xff, ...params]; }
// "NC": the nozzle check pattern; variant 1 is the alternate pattern.
export const nozzleCheckCmd = (variant = 0) => remoteCommand('N', 'C', [0x00, variant === 1 ? 0x10 : 0x00]);
// "CH": group 0 all, 1 black, 2 color; `power` is the stronger cycle (0x10).
export const headCleanCmd = (group = 0, power = false) => remoteCommand('C', 'H', [0x00, (group & 0x0f) | (power ? 0x10 : 0x00)]);
// "JE": end of job. An L350 printed its nozzle check only once the job ended.
export const jobEndCmd = () => remoteCommand('J', 'E', [0x00]);

// Packet mode left, remote mode with the commands, a form feed to eject a
// printed sheet (an L3060 otherwise sat in WAITING with it half out), then JE
// in remote mode of its own (upstream remote::BuildJob).
export function buildJob(commands, printsPage = false) {
  const job = [...LEAVE_PACKET_MODE, ...ENTER_REMOTE];
  for (const c of commands) job.push(...c);
  job.push(...LEAVE_REMOTE);
  if (printsPage) job.push(0x0c);
  job.push(...ENTER_REMOTE, ...jobEndCmd(), ...LEAVE_REMOTE);
  return job;
}

// The factory command as print data: ESC @, ESC | 00 + LE length + body. An
// L3060 that answers 0x84 with NA on EPSON-CTRL ran its cleaning this way.
export function buildFactoryJob(body) {
  return [...LEAVE_PACKET_MODE, 0x1b, 0x40, 0x1b, 0x7c, 0x00, body.length & 0xff, (body.length >> 8) & 0xff, ...body];
}

// ---------------------------------------------------------------- database

const LEVEL_ORDER = ['gentle', 'normal', 'medium', 'strong'];

// One byte is the only payload ever verified; 0xFF is listed where nobody
// knows what it does. Both rule a level out of the factory route.
function usableLevel(bytes) { return Array.isArray(bytes) && bytes.length === 1 && Number.isInteger(bytes[0]) && bytes[0] >= 0 && bytes[0] < 0xff; }

function levelMap(model, group) {
  const c = model && model.cleaning && typeof model.cleaning === 'object' ? model.cleaning : {};
  const m = c[group];
  return m && typeof m === 'object' ? m : {};
}

// Factory payload for a request, or null (upstream FactoryPayload).
export function factoryPayload(model, req) {
  if (!model || !model.rkey || req.action === ACTIONS.nozzle) return null;
  let map, level = req.level || 'normal';
  if (req.action === ACTIONS.power) { map = levelMap(model, 'charge'); level = 'normal'; }
  else map = levelMap(model, req.group === 'black' ? 'black' : req.group === 'color' ? 'color' : 'clean');
  const bytes = map[level];
  return usableLevel(bytes) ? bytes : null;
}

// Levels the UI offers for a head cleaning in `group`: the factory ones the
// entry lists, and always "normal" (the printer's own, by print data).
export function cleaningLevels(model, group = 'all') {
  const map = levelMap(model, group === 'black' ? 'black' : group === 'color' ? 'color' : 'clean');
  const listed = Object.keys(map).filter((l) => usableLevel(map[l]));
  const all = [...new Set(['normal', ...listed])];
  return all.sort((a, b) => (LEVEL_ORDER.indexOf(a) + 1 || 99) - (LEVEL_ORDER.indexOf(b) + 1 || 99));
}

// 'factory' (0x84 over EPSON-CTRL), 'remote' (print data), 'factory_print'
// (0x84 as print data), or { route: '', why } (upstream Maintenance::Route).
export function routeFor(model, req) {
  const cleaning = req.action !== ACTIONS.nozzle;
  const listed = cleaning && !!factoryPayload(model, req);
  if (req.factoryAsPrintData) {
    return listed ? { route: 'factory_print' }
      : { route: '', why: 'Sending the factory command as print data needs this printer\'s database entry to list a cleaning byte for this request, and it lists none.' };
  }
  if (listed && !req.remoteOnly) return { route: 'factory' };
  const level = req.level || 'normal';
  if (req.action === ACTIONS.clean && level !== 'normal') {
    const nozzles = `${req.group || 'all'} nozzles`;
    const alone = req.group === 'black' || req.group === 'color';
    const listedForAll = usableLevel(levelMap(model, 'clean')[level]);
    let why;
    if (listed) why = `The print-data cleaning has only the printer's own level ("normal"); "${level}" is a factory command, which the print-data route does not send.`;
    else if (alone && listedForAll) why = `This printer's database entry lists a "${level}" cleaning for all nozzles, but none for the ${nozzles} alone. Those go only as print data, at the printer's own level ("normal").`;
    else why = `This printer's database entry lists no "${level}" cleaning${alone ? ` for the ${nozzles}` : ''}; the print-data cleaning has only the printer's own level ("normal").`;
    return { route: '', why };
  }
  return { route: 'remote' };
}

// ---------------------------------------------------------------- gate

// What stops a power cleaning in the maintenance box itself, whatever else the
// printer reports (upstream BoxObjection, #79). The level is the box's free
// space; how much a power cleaning needs isn't published, so only a box with
// none left, or none fitted, counts. null when the box allows it.
export function boxObjection(status) {
  const mb = status && status.maintenanceBox;
  if (!mb) return null;
  if (mb.level === 0 || mb.status === 'EMPTY')
    return { error: 'MAINTENANCE BOX FULL', errorCode: null, explanation: 'The maintenance box reports no free space. A power cleaning would send its ink into a full box. Replace the maintenance box first.' };
  if (mb.status === 'MISSING')
    return { error: 'NO MAINTENANCE BOX', errorCode: null, explanation: 'The printer reports no maintenance box. Fit one before a power cleaning.' };
  return null;
}

// null when the printer is in a state to do this (upstream EvaluateMaintenance).
export function evaluateMaintenance(status, action) {
  const printing = action === ACTIONS.nozzle;
  if (!status || !status.valid)
    return { error: 'STATUS UNREADABLE', errorCode: null, explanation: 'The printer did not report its state, so there is no telling whether it is ready, or afterwards whether the command ran.' };
  if (status.errorCode !== null) {
    let explanation;
    if (status.errorCode === ERR_SERVICE_REQUEST || status.errorCode === ERR_CARTRIDGE_OVERFLOW)
      explanation = 'The printer will not clean or print while its waste ink pads count as full. Reset the waste ink pad counters first (step 4).';
    else if (status.errorCode === ERR_INK_OUT)
      explanation = printing ? 'The printer does not print with an empty cartridge. Replace it first.'
        : 'A cleaning with an empty cartridge draws air into the print head instead of ink. Replace the empty cartridge first.';
    else if (status.errorCode === ERR_PAPER_OUT && printing) explanation = 'Load plain paper, then run the nozzle check again.';
    else explanation = 'Clear the error on the printer first, then try again.';
    return { error: status.error, errorCode: status.errorCode, explanation };
  }
  if (status.stateCode !== STATE_IDLE)
    return { error: 'PRINTER BUSY', errorCode: null, explanation: `The printer is ${status.state || 'not idle'}. Wait until it is idle and try again.` };
  // A power cleaning sends far more ink into the box than a normal one, and
  // Epson's own utility refuses one on a box short of space (#79).
  if (action === ACTIONS.power) return boxObjection(status);
  return null;
}

// ---------------------------------------------------------------- I/O

// One status poll: a single D4 session, one 'st'. With acceptPlain, a report
// the printer sent by itself outside packet mode answers too.
// -> { deviceFound, status (valid or null) }
async function pollStatus(transport, log, acceptPlain) {
  const session = new D4Session(transport, log, { replyTimeoutMs: 1500, dataTimeoutMs: 2000 });
  try {
    const started = await session.start();
    if (/Transport failure/.test(session.lastError)) return { deviceFound: false, status: null };
    if (!started) {
      if (acceptPlain) {
        const plain = findPlainStatus(session.framer.received);
        if (plain.length) {
          log('trace', `The printer is out of packet mode but sent its status by itself (${plain.length} bytes); that answers this poll.`);
          const s = parseStatus(plain);
          if (s.valid) return { deviceFound: true, status: s };
        }
      }
      return { deviceFound: true, status: null };
    }
    const reply = await session.exchange([0x73, 0x74, 0x01, 0x00, 0x01]);
    const s = reply && reply.length ? parseStatus(reply) : null;
    return { deviceFound: true, status: s && s.valid ? s : null };
  } finally {
    await session.close().catch(() => {});
  }
}

// The factory command, once, in one session: no retry - a cleaning is never
// asked twice on silence the way a read is.
async function sendFactory(transport, model, payload, log) {
  const session = new D4Session(transport, log);
  try {
    if (!(await session.open())) return { sent: false, error: `Handshake failed: ${session.lastError}` };
    const reply = await session.exchange(factoryCommand(model.rkey, CMD_CLEAN, payload));
    return { sent: true, reply: reply || [] };
  } finally {
    await session.close().catch(() => {});
  }
}

// Raw print data on the same bulk OUT endpoint, no D4 framing.
async function sendPrintData(transport, job, log) {
  log('trace', `[OUT] print data (${job.length} B)\n${hex(job)}`);
  const ok = await transport.send(job);
  // Some firmware answers the packet-mode exit; take it so it can't be the
  // first reply the next session sees.
  const drained = await transport.drain(300);
  if (drained.length) log('trace', `[IN]  after print data (${drained.length} B): "${printable(drained)}"`);
  return ok;
}

// '||:84:OK;' out of a reply.
function replyText(reply) {
  let t = String.fromCharCode(...reply);
  const s = t.indexOf('||');
  if (s >= 0) t = t.slice(s);
  const e = t.indexOf(';');
  if (e >= 0) t = t.slice(0, e + 1);
  return t.replace(/[^\x20-\x7e]/g, '');
}

const duration = (s) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);

// ---------------------------------------------------------------- run

// req: { action, level, group: 'all'|'black'|'color', nozzleVariant, remoteOnly, factoryAsPrintData }
// handlers.onBlocker(b)            -> Promise<bool>
// handlers.confirm({route, before})-> Promise<bool>  the one question
// handlers.onProgress(text, status, seconds)
// handlers.stopWatching()          -> bool  the user stopped watching (the printer carries on)
// opts: timing, overridable for tests.
//
// out.phase: not_supported | device_not_found | aborted | send_failed |
// never_started | error | timed_out | stopped | done (upstream MaintenancePhase).
export async function runMaintenance(transport, model, req, handlers, log, opts = {}) {
  const o = {
    pollIntervalMs: 2000, startWindowSeconds: 45, cleanTimeoutSeconds: 600, chargeTimeoutSeconds: 600,
    nozzleTimeoutSeconds: 180, expectedMarginSeconds: 60, ...opts,
  };
  const out = {
    phase: 'not_started', success: false, action: req.action, route: '', fallbackFrom: '', sent: false, reply: '',
    started: false, silentWhileWorking: false, seconds: 0, expectedSeconds: 0,
    before: null, after: null, last: null, padDeltas: [], overrides: [], error: null,
  };
  const progress = (text, status = null) => handlers.onProgress && handlers.onProgress(text, status, out.seconds);

  const r = routeFor(model, req);
  out.route = r.route;
  if (!r.route) { out.phase = 'not_supported'; out.error = r.why; log('error', r.why); return out; }

  // ---- Preflight: the state it starts from, and the counters a cleaning
  // will move, when the model can read them.
  log('info', 'Reading the printer\'s current state...');
  progress('Reading the printer\'s state…');
  const counters = model && (model.rkey || model.jig) ? counterSpecs(model) : [];
  if (counters.length) {
    out.before = await readPrinter(transport, model, log, () => {});
  } else {
    const p = await pollStatus(transport, log, false);
    out.before = { handshake: p.deviceFound && !!p.status, status: p.status, values: new Map() };
  }
  if (!out.before.handshake || !out.before.status) {
    out.phase = 'device_not_found';
    out.error = 'The printer did not answer the status query. Nothing was sent.';
    log('error', out.error);
    return out;
  }

  // ---- Gate: the same policy as a reset's - nobody to ask is a no.
  const blocker = evaluateMaintenance(out.before.status, req.action);
  if (blocker) {
    if (!(handlers.onBlocker && (await handlers.onBlocker(blocker)))) {
      out.phase = 'aborted';
      out.error = `Stopped on ${blocker.error}. Nothing was sent.`;
      log('info', out.error);
      return out;
    }
    out.overrides.push({ gate: 'blocker', error: blocker.error, errorCode: blocker.errorCode });
  }

  // A full or missing box behind another objection is its own question: going
  // past the printer's error must not go past the box unasked.
  if (blocker && req.action === ACTIONS.power) {
    const box = boxObjection(out.before.status);
    if (box && box.error !== blocker.error) {
      if (!(handlers.onBlocker && (await handlers.onBlocker(box)))) {
        out.phase = 'aborted';
        out.error = `Stopped on ${box.error}. Nothing was sent.`;
        log('info', out.error);
        return out;
      }
      out.overrides.push({ gate: 'blocker', error: box.error, errorCode: null });
    }
  }

  // How much room the box has left, before the person is asked.
  const free = out.before.status.maintenanceBox?.level;
  if (req.action === ACTIONS.power && free > 0)
    log('info', `The maintenance box reports ${free}% free space. A power cleaning sends a lot of ink into it. If Epson's utility asked for a new box, fit one first.`);

  if (!(handlers.confirm && (await handlers.confirm({ route: out.route, before: out.before })))) {
    out.phase = 'aborted';
    out.error = 'Declined at the confirmation. Nothing was sent.';
    log('info', out.error);
    return out;
  }

  const levelText = req.action === ACTIONS.power ? 'charge' : (req.level || 'normal');

  // ---- Send, once.
  if (out.route === 'factory') {
    const payload = factoryPayload(model, req);
    log('info', `Sending the ${req.action} to the printer (its own maintenance command 0x84, level ${levelText}, byte 0x${payload[0].toString(16).padStart(2, '0')})...`);
    progress('Sending the command…');
    const run = await sendFactory(transport, model, payload, log);
    if (!run.sent) { out.phase = 'send_failed'; out.error = run.error; log('error', out.error); return out; }
    out.sent = true;
    out.reply = replyText(run.reply);
    log('info', `Printer answered: ${out.reply || '(nothing)'}`);

    // Anything but OK is a refusal. No answer at all may still have run;
    // the status says.
    if (out.reply && !out.reply.includes(':84:OK')) {
      // NA is a plain no: on an L1800 and an L3060 nothing ran, so the
      // cleaning goes once more as print data. The printer's own cleaning
      // (CH) is its normal level; any other level goes as the same factory
      // command inside a print job, which the L3060 ran.
      const declined = out.reply.includes(':84:NA');
      log(declined ? 'warn' : 'error', `The printer refused the command (${out.reply}).`);
      if (!declined) { out.phase = 'send_failed'; out.error = `The printer refused the command (${out.reply}).`; return out; }
      const printersOwn = req.action === ACTIONS.power || levelText === 'normal';
      out.fallbackFrom = 'factory';
      out.route = printersOwn ? 'remote' : 'factory_print';
      log('warn', printersOwn ? 'Nothing ran. Sending the printer\'s own cleaning as print data instead, once.'
        : 'Nothing ran. Sending the same command inside a print job instead, once.');
    }
  }

  if (out.route !== 'factory') {
    let job;
    let how = ' as print data (ESC/P2 remote mode)...';
    if (out.route === 'factory_print') {
      job = buildFactoryJob(factoryBody(model.rkey, CMD_CLEAN, factoryPayload(model, req)));
      how = ` as print data, in the form of its own maintenance command (level ${levelText})...`;
    } else if (req.action === ACTIONS.nozzle) {
      job = buildJob([nozzleCheckCmd(req.nozzleVariant || 0)], true);
    } else {
      const group = req.group === 'black' ? 1 : req.group === 'color' ? 2 : 0;
      job = buildJob([headCleanCmd(group, req.action === ACTIONS.power)]);
    }
    log('info', `Sending the ${req.action} to the printer${how}`);
    progress('Sending the print data…');
    if (!(await sendPrintData(transport, job, log))) {
      out.phase = 'send_failed';
      out.error = 'The printer did not accept the print data.';
      log('error', out.error);
      return out;
    }
    out.sent = true;
  }

  await watch(transport, req, handlers, log, out, o, progress);

  // ---- What it did to the pads. Display only.
  if (out.started && counters.length && out.phase !== 'stopped') {
    progress('Reading the pad counters again…');
    out.after = await readPrinter(transport, model, log, () => {});
    if (out.after.handshake) {
      for (const spec of counters) {
        const was = evaluateCounter(spec, out.before.values), now = evaluateCounter(spec, out.after.values);
        if (!was.complete || !now.complete || !now.max) continue;
        out.padDeltas.push({ desc: spec.desc, before: was.value, after: now.value, max: now.max });
        log('info', `${spec.desc}: ${((100 * was.value) / now.max).toFixed(1)}% -> ${((100 * now.value) / now.max).toFixed(1)}%`);
      }
    }
  }
  return out;
}

async function watch(transport, req, handlers, log, out, o, progress) {
  let timeout = req.action === ACTIONS.power ? o.chargeTimeoutSeconds
    : req.action === ACTIONS.nozzle ? o.nozzleTimeoutSeconds : o.cleanTimeoutSeconds;
  const sentAt = performance.now();
  const elapsed = () => Math.floor((performance.now() - sentAt) / 1000);

  log('info', 'Watching the printer\'s status until it is done...');
  // Print data and the status query share one channel, and the query waits
  // behind the job: a printer at work on it doesn't answer in D4. An L3060
  // still sends its status outside packet mode; an L350 sends nothing, and
  // there silence is the work.
  const printData = out.route !== 'factory';
  let silent = 0;

  for (;;) {
    if (o.pollIntervalMs > 0) await sleep(o.pollIntervalMs);
    if (handlers.stopWatching && handlers.stopWatching()) {
      out.phase = 'stopped';
      out.error = 'Stopped watching. The printer carries on with whatever it was doing.';
      log('warn', out.error);
      return;
    }

    const now = await pollStatus(transport, log, printData);
    out.seconds = elapsed();

    if (!now.status) {
      if (printData && now.deviceFound) {
        if (!out.silentWhileWorking)
          log('info', 'The printer does not answer while it works through the print data. Asking again until it is idle.');
        out.silentWhileWorking = true;
        out.started = true;
        silent = 0;
        progress(`Working (not answering while busy) · ${duration(out.seconds)}`);
        if (out.seconds >= timeout) {
          out.phase = 'timed_out';
          out.error = `The printer was still not answering after ${timeout} s. It carries on by itself: wait until it is idle before using it.`;
          log('warn', out.error);
          return;
        }
        continue;
      }
      if (++silent >= SILENT_POLLS_ALLOWED) {
        out.phase = 'error';
        out.error = 'The printer stopped answering while it was being watched.';
        log('error', out.error);
        return;
      }
      continue;
    }

    silent = 0;
    out.last = now.status;
    log('trace', `${out.seconds} s: ${now.status.state}${now.status.error ? `, error ${now.status.error}` : ''}`);

    if (now.status.errorCode !== null) {
      out.phase = 'error';
      out.error = `The printer reports ${now.status.error}.`;
      log('error', out.error);
      return;
    }

    if (now.status.stateCode !== STATE_IDLE) {
      if (!out.started) log('info', `The printer is at it (${now.status.state}).`);
      out.started = true;
      // From the first CLEANING report on, which may follow a WAITING one.
      if (!out.expectedSeconds && now.status.cleaningSeconds > 0) {
        out.expectedSeconds = now.status.cleaningSeconds;
        timeout = Math.max(timeout, out.seconds + out.expectedSeconds + o.expectedMarginSeconds);
        log('info', `The printer says this takes about ${duration(out.expectedSeconds)}.`);
      }
      progress(`${now.status.state} · ${duration(out.seconds)}${out.expectedSeconds ? ` of about ${duration(out.expectedSeconds)}` : ''}`, now.status);
    } else if (out.started) {
      out.phase = 'done';
      out.success = true;
      log('info', out.silentWhileWorking
        ? `The printer is idle again after ${out.seconds} s. It didn't answer while it worked, so it couldn't be watched.`
        : `The printer finished after ${out.seconds} s.`);
      return;
    } else {
      progress(`Waiting for the printer to start · ${duration(out.seconds)}`, now.status);
    }

    if (!out.started && out.seconds >= o.startWindowSeconds) {
      out.phase = 'never_started';
      out.error = 'The printer took the command but never left IDLE. This model may not take it this way: try "Send as print data".';
      log('warn', out.error);
      return;
    }
    if (out.started && out.seconds >= timeout) {
      out.phase = 'timed_out';
      out.error = `The printer was still at it after ${timeout} s. It carries on by itself: wait until it is idle before using it.`;
      log('warn', out.error);
      return;
    }
  }
}
