// ewr-reset.js - waste pad reset lifecycle over WebUSB.
//
// Port of Session::Reset / RunLifecycle / RunCommit / VerifyReadBack
// (src/session.cpp), RunCommands (src/protocol/d4session.cpp), the write-key
// helpers (src/protocol/executor.cpp), the JIG write session
// (src/protocol/jig.cpp) and the write-path checks of src/database.cpp from
// RxNaison/Epson-Waste-Reset v1.6.2 (Apache-2.0).
//
// resetWastePads() writes nothing unless its confirm callback resolves true.

import {
  D4Session, readPrinter, addressesToRead, printable, sleep,
  enterJig, leaveJig, jigExchange, jigReadPacket, parseJigReadReply, JIG_TIMING,
} from './ewr-core.js';

const CMD_EEPROM_WRITE = 0x42;
const PIPE = 0x7c;
const ERR_SERVICE_REQUEST = 0x10;
const ERR_CARTRIDGE_OVERFLOW = 0x2c;
const STATE_BUSY = 0x02;

// The database stores write keywords as U+0000..U+00FF text, one byte each.
export function writeKeyBytes(key) {
  const bytes = Array.from(key || '', (ch) => ch.charCodeAt(0));
  if (bytes.some((b) => b > 0xff)) throw new Error('Write keyword is not one byte per character');
  return bytes;
}

export function eepromWriteCommand(rkey, address, value, wkey, addressLength) {
  const c = CMD_EEPROM_WRITE;
  const notC = ~c & 0xff;
  const shiftC = ((c >> 1) & 0x7f) | ((c << 7) & 0x80);
  const inner = [rkey & 0xff, (rkey >> 8) & 0xff, c, notC, shiftC, address & 0xff];
  if (addressLength !== 1) inner.push((address >> 8) & 0xff);
  inner.push(value & 0xff, ...wkey);
  return [PIPE, PIPE, inner.length & 0xff, (inner.length >> 8) & 0xff, ...inner];
}

const canEncode = (model, addr) => (model.wlen ?? 2) === 2 || addr <= 0xff;

// A number on the write path - an address, a reset value, a commit mask - is
// a whole number within its limit, or the entry is malformed: wrapping 70000
// to 4464 would name a cell nobody meant (upstream WriteNumber).
function writeNumber(v, limit, what, model) {
  if (!Number.isInteger(v) || v < 0 || v > limit)
    throw new Error(`${model.name}: ${what} ${JSON.stringify(v)} in database.json is out of range, so this model can't be reset.`);
  return v;
}

// Throws on a malformed write path (upstream refuses to load such an entry).
export function checkWritePath(model) {
  for (const g of model.pad_groups || []) {
    const addrs = Array.isArray(g.addresses) ? g.addresses : [];
    const resets = Array.isArray(g.reset) ? g.reset : [];
    addrs.forEach((a) => writeNumber(a, 0xffff, 'address', model));
    resets.forEach((r) => writeNumber(r, 0xff, 'reset value', model));
    if (resets.length > addrs.length)
      throw new Error(`${model.name}: a pad group in database.json has more reset values than addresses, so this model can't be reset.`);
  }
  for (const c of model.close || []) {
    if (!c || typeof c !== 'object') continue;
    // No address would rewrite byte 0 after every reset.
    if (c.addr === undefined) throw new Error(`${model.name}: a commit step in database.json has no address, so this model can't be reset.`);
    writeNumber(c.addr, 0xffff, 'commit address', model);
    writeNumber(c.and ?? 0xff, 0xff, 'commit mask', model);
    writeNumber(c.or ?? 0, 0xff, 'commit mask', model);
  }
}

// Every byte a waste pad reset writes, straight from the database: pad-group
// addresses with their reset values, skipping anything above mem_high or
// that the model's address field can't express. Throws on a malformed entry.
export function planReset(model) {
  checkWritePath(model);
  const writes = [];
  for (const g of model.pad_groups || []) {
    const addrs = g.addresses || [];
    for (let i = 0; i < addrs.length; i++) {
      const addr = addrs[i];
      if (addr > model.mem_high || !canEncode(model, addr)) continue;
      writes.push({ addr, value: (g.reset || [])[i] ?? 0, group: g.desc || '' });
    }
  }
  return writes;
}

// planReset that answers [] instead of throwing, for enabling buttons.
export function safePlanReset(model) {
  try { return planReset(model); } catch { return []; }
}

// The swap is legal only when both keywords have the same length (upstream
// SubstituteTrailingWriteKey).
const hasAlternateKey = (model) => !!model.wkey && !!model.wkey1 && model.wkey1.length === model.wkey.length;

// Why a write was turned down (upstream WriteRefusalAdvice).
function refusalAdvice(na, bothKeys) {
  if (na)
    return (bothKeys
      ? 'Both of the database\'s write keywords for this model were refused, which is how printers answer a key that is not their own.'
      : 'Printers answer this to a write key that is not their own.')
      + ' Check that the selected model is this printer. If the printer shows an error, clear it and try again.';
  return bothKeys
    ? 'Neither of the database\'s write keywords for this model was accepted: the entry may not match this printer.'
    : 'The write key may not match this model.';
}

// EvaluateBlocker: anything that should stop a reset before it writes.
export function evaluateBlocker(status) {
  if (!status || !status.valid) return null;
  if (status.errorCode === null && status.stateCode === STATE_BUSY) {
    return {
      error: 'PRINTER BUSY', errorCode: null,
      explanation: 'The printer is busy (initializing, printing or cleaning), and busy printers can leave active errors out of their status report. Wait until it is idle and try again.',
    };
  }
  if (status.truncated && status.errorCode === null) {
    return {
      error: 'INCOMPLETE STATUS REPORT', errorCode: null,
      explanation: 'The status report ended mid-field, so an error entry may be part of what never arrived.',
    };
  }
  if (status.errorCode === null) return null;
  // The waste-pad errors are what a reset clears.
  if (status.errorCode === ERR_SERVICE_REQUEST || status.errorCode === ERR_CARTRIDGE_OVERFLOW) return null;
  return {
    error: status.error, errorCode: status.errorCode,
    explanation: `Printers with an active ${status.error} error usually refuse the reset. Clear the error first.`,
  };
}

const contains = (reply, token) => !!reply && String.fromCharCode(...reply).includes(token);

// One D4 session; every write must come back ':42:OK;'. A lost ack is resent
// (a write is idempotent). ':42:NG;' or ':42:NA;' earns one retry with the
// alternate keyword (an R220 answers NA to a key that isn't its own, #63);
// a second refusal ends the run. opts.alternateFirst sends wkey1 from the
// start (the second pass after acknowledged-but-dropped writes).
async function runWrites(transport, model, writes, log, onProgress, opts = {}) {
  const maxAttempts = opts.maxAttempts ?? 3;
  const result = { verified: 0, total: writes.length, alternateKeyUsed: false, rejected: 0, error: null };
  const primary = writeKeyBytes(model.wkey);
  const alternate = hasAlternateKey(model) ? writeKeyBytes(model.wkey1) : null;
  let key = opts.alternateFirst && alternate ? alternate : primary;

  const session = new D4Session(transport, log);
  try {
    if (!(await session.open())) {
      result.error = `Handshake failed before writing: ${session.lastError}`;
      return result;
    }

    let restartNeeded = false;
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i];
      onProgress(i, writes.length, w);
      let confirmed = false;
      let switchedKey = false;
      let replied = false;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (attempt > 1) await sleep(300);
        if (restartNeeded) {
          if (!(await session.restart())) {
            result.error = `The printer stopped answering mid-reset (${session.lastError}). ${result.verified} of ${writes.length} writes were confirmed.`;
            return result;
          }
          restartNeeded = false;
        }

        const reply = await session.exchange(eepromWriteCommand(model.rkey, w.addr, w.value, key, model.wlen ?? 2));
        if (!reply || !reply.length) {
          if (/Transport failure/.test(session.lastError)) { result.error = session.lastError; return result; }
          log('warn', `Write ${i + 1}/${writes.length} (address ${w.addr}) drew no reply; resending.`);
          restartNeeded = true;
          continue;
        }
        replied = true;

        const ng = contains(reply, ':42:NG;');
        const na = !ng && contains(reply, ':42:NA;');
        if (ng || na) {
          const token = ng ? ':42:NG;' : ':42:NA;';
          if (alternate && key !== alternate) {
            switchedKey = true;
            key = alternate; // stays for the remaining writes
            attempt--;       // the key retry doesn't use up an attempt
            log('warn', `Write key refused (${token}); retrying with the alternate keyword (wkey1).`);
            continue;
          }
          result.rejected++;
          result.error = `Printer ${ng ? 'REJECTED' : 'REFUSED'} the write to address ${w.addr} (${token}). ${refusalAdvice(na, !!alternate && key === alternate)}`;
          return result;
        }
        if (contains(reply, ':42:OK;')) { confirmed = true; break; }
        log('warn', `Write ${i + 1} reply has no :42:OK;: "${printable(reply)}"`);
      }

      if (!confirmed) {
        result.error = replied
          ? `Write to address ${w.addr} was answered but never confirmed with :42:OK; after ${maxAttempts} attempts. Some writes may have applied: power-cycle the printer and read it again.`
          : `Write to address ${w.addr} was not acknowledged after ${maxAttempts} attempts.`;
        return result;
      }
      if (switchedKey) result.alternateKeyUsed = true;
      result.verified++;
      log('info', `Write ${i + 1}/${writes.length}: EEPROM[${w.addr}] <- 0x${w.value.toString(16).padStart(2, '0')} confirmed (:42:OK;)`);
    }
    onProgress(writes.length, writes.length);
    return result;
  } finally {
    await session.close().catch(() => {});
  }
}

// "JGPS" 06 00, the read packet's five address/count bytes, then the value.
export function jigWritePacket(address, value) {
  return [0x4a, 0x47, 0x50, 0x53, 0x06, 0x00, (address >> 8) & 0xff, address & 0xff, 0x00, 0x01, 0x00, value & 0xff];
}

// One JIG write session (upstream jig::RunWriteSession). The printer answers no
// JIG write, so each byte is read back as it's written, up to three times.
// Nothing goes out until a JIG read has answered: a printer that didn't enter
// JIG mode would take the writes as print data. Same result shape as runWrites.
async function runJigWrites(transport, model, writes, log, onProgress) {
  const result = { verified: 0, total: writes.length, alternateKeyUsed: false, rejected: 0, error: null };
  if (!writes.length) { result.error = 'A JIG write session was handed no writes; nothing was sent.'; return result; }
  const e = await enterJig(transport, log);
  if (!e.entered) { result.error = `Handshake failed before writing: ${e.error}`; return result; }
  try {
    const probe = await jigExchange(transport, log, jigReadPacket(writes[0].addr), 'read', JIG_TIMING.ackMs);
    if (!probe.sent || parseJigReadReply(probe.reply) === null) {
      result.error = probe.sent
        ? 'The printer did not answer a JIG read: it does not seem to take JIG mode. Nothing was written.'
        : 'Transport failure during the JIG read before the writes. Nothing was written.';
      return result;
    }
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i];
      const target = `0x${w.addr.toString(16).toUpperCase().padStart(4, '0')} <- 0x${w.value.toString(16).toUpperCase().padStart(2, '0')}`;
      onProgress(i, writes.length, w);
      let verified = false, lastRead = null;
      for (let attempt = 1; attempt <= JIG_TIMING.attempts && !verified; attempt++) {
        if (attempt > 1) {
          log('warn', `Write ${i + 1}/${writes.length} (${target}): retrying (attempt ${attempt}/${JIG_TIMING.attempts})...`);
          await sleep(JIG_TIMING.retryDelayMs);
        }
        // Nothing answers a write; anything that does arrive goes to the trace.
        const wr = await jigExchange(transport, log, jigWritePacket(w.addr, w.value), 'write', JIG_TIMING.drainMs);
        if (!wr.sent) { result.error = `Transport failure during JIG write ${i + 1}`; return result; }
        const rb = await jigExchange(transport, log, jigReadPacket(w.addr), 'read back', JIG_TIMING.ackMs);
        if (!rb.sent) { result.error = `Transport failure during JIG write ${i + 1}`; return result; }
        const v = parseJigReadReply(rb.reply);
        if (v !== null) { lastRead = v; verified = v === w.value; }
        if (!verified) log('trace', `[WARNING] JIG write ${target}: ${v === null ? 'the read-back went unanswered' : 'it reads back another value'}`);
      }
      if (!verified) {
        const found = lastRead === null ? 'its read-back went unanswered' : `it reads back 0x${lastRead.toString(16).toUpperCase().padStart(2, '0')}`;
        result.error = `EEPROM write not confirmed after ${JIG_TIMING.attempts} attempts (write ${i + 1}, ${target}): ${found}.`;
        return result;
      }
      result.verified++;
      log('info', `Write ${i + 1}/${writes.length}: EEPROM ${target} verified by read-back (JIG).`);
    }
    onProgress(writes.length, writes.length);
    return result;
  } finally {
    await leaveJig(transport, log).catch(() => {});
  }
}

// Keyed or JIG, whichever this model takes.
const writeBatch = (transport, model, writes, log, onProgress, opts) => (model.jig
  ? runJigWrites(transport, model, writes, log, onProgress)
  : runWrites(transport, model, writes, log, onProgress, opts));

// Commit: re-mask the flag byte(s) so the firmware keeps the new values
// across a power cycle. Returns true/false, or null when the model has none.
async function runCommit(transport, model, log, opts) {
  const closeOps = (model.close || []).filter((c) => c && typeof c.addr === 'number' && c.addr <= model.mem_high && canEncode(model, c.addr)
    && ((c.and ?? 0xff) !== 0xff || (c.or ?? 0) !== 0)); // an op that changes nothing costs a needless write
  if (!closeOps.length) return null;
  log('info', 'Commit step: latching the new counter values...');
  const addrs = [...new Set(closeOps.map((c) => c.addr))];
  const cur = await readPrinter(transport, model, log, () => {}, addrs);
  const commitWrites = [];
  let readable = cur.handshake;
  for (const op of closeOps) {
    const raw = cur.values.get(op.addr);
    if (raw === null || raw === undefined) { readable = false; break; }
    const updated = (raw & (op.and ?? 0xff)) | (op.or ?? 0);
    if (updated !== raw) commitWrites.push({ addr: op.addr, value: updated, group: 'commit' });
  }
  if (!readable) { log('warn', 'Commit step skipped: the flag byte could not be read.'); return false; }
  if (!commitWrites.length) { log('info', 'Commit step: the flag byte already holds the committed value.'); return true; }
  const r = await writeBatch(transport, model, commitWrites, log, () => {}, opts);
  log(r.error ? 'warn' : 'info', r.error ? `Commit step did not complete: ${r.error}` : 'Commit step confirmed by the printer.');
  return !r.error;
}

// Reads the written bytes back. `unchanged` counts the mismatches still
// holding their preflight value: the write was acknowledged and dropped.
async function verifyReadBack(transport, model, writes, readAddrs, before, log, onProgress) {
  log('info', 'Verifying: reading the counters back...');
  const after = await readPrinter(transport, model, log, (i, n) => onProgress('verify', i, n), readAddrs);
  const v = { ran: false, mismatches: 0, unread: 0, unchanged: 0 };
  if (!after.handshake || ![...after.values.values()].some((x) => x !== null)) {
    v.unread = writes.length;
    log('info', 'Read-back verification unavailable (the printer did not answer the read queries).');
    return { after, verification: v };
  }
  v.ran = true;
  for (const w of writes) {
    const now = after.values.get(w.addr);
    if (now === null || now === undefined) v.unread++;
    else if (now !== w.value) {
      v.mismatches++;
      if (before.values.get(w.addr) === now) v.unchanged++;
    }
  }
  if (!v.mismatches && !v.unread) log('info', 'Read-back verification: every byte holds its reset value.');
  else if (v.mismatches) log('warn', `Read-back verification: ${v.mismatches} byte(s) do not hold their reset value (${v.unchanged} kept the old value).`);
  else log('info', `Read-back verification incomplete: ${v.unread} byte(s) did not answer.`);
  return { after, verification: v };
}

// The whole reset.
// handlers.detectedModel  database model the printer reported, or null
// handlers.onBlocker(b)   -> Promise<bool>  push past a printer error / db conflict
// handlers.confirm(plan)  -> Promise<bool>  the one final yes before any write
// onProgress(stage, i, n) stage: 'preflight' | 'write' | 'verify'
//
// out.phase: not_started | not_supported | aborted | write_failed | done.
// 'done' is not success: the read-back has the last word, so out.ok is false
// when any byte reads back without its reset value.
export async function resetWastePads(transport, model, handlers, log, onProgress = () => {}) {
  const out = { phase: 'not_started', ok: false, plan: null, before: null, after: null, writes: null, committed: null, verification: null, alternateKeyUsed: false, overrides: [], error: null };

  // ---- Checks that need no I/O: a reset that can't run stops here.
  let writes;
  try {
    writes = planReset(model);
  } catch (e) {
    out.phase = 'not_supported';
    out.error = e.message;
    return out;
  }
  out.plan = writes;
  if (!(model.pad_groups || []).some((g) => (g.addresses || []).length)) {
    out.phase = 'not_supported';
    out.error = `${model.name} has no reset addresses in the database yet. Nothing was sent.`;
    return out;
  }
  if (!writes.length) {
    out.phase = 'not_supported';
    out.error = `None of ${model.name}'s reset addresses can be written: they lie beyond its memory or its address field. Nothing was sent.`;
    return out;
  }
  if (!model.jig) {
    if (!model.rkey || !model.wkey) { out.phase = 'not_supported'; out.error = `${model.name} has no read/write key in the database. Nothing was sent.`; return out; }
    writeKeyBytes(model.wkey);
  }

  // Model gate: one model's values in another printer's EEPROM is the mistake
  // worth preventing. A printer that names nothing can't contradict.
  if (handlers.detectedModel && handlers.detectedModel !== model.name) {
    out.phase = 'aborted';
    out.error = `The printer reports ${handlers.detectedModel}, not ${model.name}. Nothing was written.`;
    return out;
  }

  // Preflight: status plus every counter and reset byte. Doubles as the backup.
  log('info', 'Preflight: reading status and counters before writing (read-only)...');
  const readAddrs = [...new Set([...addressesToRead(model), ...writes.map((w) => w.addr)])];
  out.before = await readPrinter(transport, model, log, (i, n) => onProgress('preflight', i, n), readAddrs);
  if (!out.before.handshake) {
    // Not a gate anyone declined: the read itself failed.
    out.phase = 'not_started';
    out.error = `The printer did not answer the read-only preflight, and this reset does not run blind. Nothing was written. (${out.before.error})`;
    return out;
  }
  if (!out.before.status || !out.before.status.valid) {
    out.phase = 'aborted';
    out.error = 'The printer did not return a readable status report, so its error state is unknown. Nothing was written.';
    return out;
  }
  if (writes.every((w) => out.before.values.get(w.addr) === null)) {
    out.phase = 'not_supported';
    out.error = model.jig && out.before.error
      ? `${out.before.error} Nothing was written.`
      : 'The printer refused every EEPROM read, so the reset could not be verified. Nothing was written.';
    return out;
  }

  const blocker = evaluateBlocker(out.before.status);
  if (blocker) {
    if (!(handlers.onBlocker && (await handlers.onBlocker(blocker)))) {
      out.phase = 'aborted';
      out.error = `Aborted on ${blocker.error}. Nothing was written.`;
      return out;
    }
    out.overrides.push({ gate: 'blocker', error: blocker.error, errorCode: blocker.errorCode });
  }
  if (model.conflict) {
    const b = {
      error: 'DATABASE CONFLICT', errorCode: null,
      explanation: 'Independent sources disagree about this model\'s EEPROM write path, so the database values may be wrong for some units.',
    };
    if (!(handlers.onBlocker && (await handlers.onBlocker(b)))) {
      out.phase = 'aborted';
      out.error = 'Aborted on a database conflict. Nothing was written.';
      return out;
    }
    out.overrides.push({ gate: 'db_conflict', error: b.error, errorCode: null });
  }

  if (!(handlers.confirm && (await handlers.confirm({ model, writes, before: out.before })))) {
    out.phase = 'aborted';
    out.error = 'Reset cancelled at the confirmation. Nothing was written.';
    return out;
  }

  const reportAlternateKey = () => log('warn', 'This printer did not take the database\'s primary write keyword and took the alternate one (wkey1). Worth reporting upstream: https://github.com/RxNaison/Epson-Waste-Reset/issues');

  // ---- Writes.
  log('info', `Writing ${writes.length} EEPROM bytes...`);
  out.writes = await writeBatch(transport, model, writes, log, (i, n) => onProgress('write', i, n));
  out.alternateKeyUsed = out.writes.alternateKeyUsed;
  if (out.alternateKeyUsed) reportAlternateKey();
  if (out.writes.error) { out.phase = 'write_failed'; out.error = out.writes.error; return out; }

  out.committed = await runCommit(transport, model, log, {});

  // ---- Read-back verification.
  let rb = await verifyReadBack(transport, model, writes, readAddrs, out.before, log, onProgress);
  out.after = rb.after;
  out.verification = rb.verification;

  // Acknowledged is not applied. An ET-3950 (#63) and an XP-950 answer
  // ':42:OK;' to any key and keep their old values unless it is their own.
  // So when every byte that disagrees still holds what the preflight read, a
  // model with a second keyword gets the same writes once more with it.
  let triedAlternateKey = out.alternateKeyUsed;
  let primaryKeyTaken = false;
  const v0 = out.verification;
  if (v0.mismatches > 0 && v0.unchanged === v0.mismatches && !triedAlternateKey && hasAlternateKey(model)) {
    log('warn', `The printer acknowledged every write, but ${v0.unchanged} byte(s) kept their old value. Some printers answer a write key that is not theirs this way, so the writes go once more with the model's alternate keyword (wkey1).`);
    const second = await runWrites(transport, model, writes, log, (i, n) => onProgress('write', i, n), { alternateFirst: true });
    triedAlternateKey = true;
    if (second.rejected > 0) {
      // A printer that refuses the alternate keyword tells keys apart, so its
      // ':42:OK;' to the primary one was real.
      primaryKeyTaken = true;
      log('info', 'The printer refused the alternate keyword, so the primary one was its own: the bytes disagree for another reason.');
    } else if (second.error) {
      out.phase = 'write_failed';
      out.error = second.error;
      return out;
    } else {
      out.writes = second;
      if (out.committed !== null) out.committed = await runCommit(transport, model, log, { alternateFirst: true });
      rb = await verifyReadBack(transport, model, writes, readAddrs, out.before, log, onProgress);
      out.after = rb.after;
      out.verification = rb.verification;
      // Every write is acknowledged either way: only the read-back says the
      // alternate keyword worked.
      if (out.verification.ran && !out.verification.mismatches && !out.verification.unread) {
        out.alternateKeyUsed = true;
        reportAlternateKey();
      }
    }
  }

  const v = out.verification;
  if (v.mismatches > 0) {
    out.error = `${model.jig ? 'Every write read back as written in its session, but' : 'The printer acknowledged the writes, but'} ${v.mismatches} byte(s) read back without their reset value.`;
    // A JIG write has no key to blame.
    if (v.unchanged === v.mismatches && !primaryKeyTaken && !model.jig)
      out.error += triedAlternateKey && hasAlternateKey(model)
        ? ' They kept their old values with both of the database\'s write keywords for this model: neither is this printer\'s, or its firmware takes no EEPROM writes.'
        : ' They kept their old values, which is how some printers answer a write key that is not theirs: the database\'s key for this model may not be this printer\'s.';
  }
  out.ok = v.mismatches === 0;
  out.phase = 'done';
  return out;
}
