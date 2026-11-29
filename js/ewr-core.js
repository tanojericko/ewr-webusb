// ewr-core.js - WebUSB port of the Epson Waste Reset (EWR) protocol layers:
// IEEE 1284.4 (D4) session and EPSON-CTRL status / EEPROM read.
//
// Ported from RxNaison/Epson-Waste-Reset v1.6.1 (Apache-2.0):
// src/protocol/d4session.cpp, src/protocol/replies.cpp, src/database.cpp,
// src/info.cpp, and the read side of src/protocol/jig.cpp.
//
// This module only reads. EEPROM writes live in ewr-reset.js.

// ---------------------------------------------------------------- constants

export const EPSON_VID = 0x04b8;

const D4 = {
  INIT: 0x00, OPEN_CHANNEL: 0x01, CLOSE_CHANNEL: 0x02, CREDIT: 0x03,
  CREDIT_REQUEST: 0x04, EXIT: 0x08, GET_SOCKET_ID: 0x09, EJL_ENTER: 0x45, ERROR: 0x7f,
  REPLY: 0x80, INIT_REVISION: 0x10,
};
const SOCKET_EPSON_CTRL = 0x02;
const CMD_EEPROM_READ = 0x41;
const PIPE = 0x7c; // '|'

// EJL escape out of the printing PDL into 1284.4 mode. Leading NULs flush the
// parser. Byte-identical to the L3210 capture in upstream models/L3210.c.
const EJL_ENTER = [
  0x00, 0x00, 0x00, 0x1b, 0x01, ...ascii('@EJL 1284.4\n@EJL\n@EJL\n'),
];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ascii(s) { return Array.from(s, (c) => c.charCodeAt(0)); }
export function hex(bytes, max = 512) {
  const a = Array.from(bytes.slice(0, max), (b) => b.toString(16).padStart(2, '0'));
  let out = '';
  for (let i = 0; i < a.length; i += 16) out += a.slice(i, i + 16).join(' ') + '\n';
  if (bytes.length > max) out += `... (${bytes.length - max} more bytes)\n`;
  return out.trimEnd();
}
export function printable(bytes) {
  return Array.from(bytes, (b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : b === 0x0d ? '\\r' : b === 0x0a ? '\\n' : b === 0x0c ? '\\f' : '.')).join('');
}

// ---------------------------------------------------------------- transport

// WebUSB has no timeout on transferIn, so one reader loop runs for the life
// of the claim and parks chunks here; drain() waits on that queue with its
// own timeout - the shape of upstream's ITransport::Drain.
export class WebUsbTransport {
  constructor(device, iface, log) {
    this.device = device;
    this.iface = iface; // {interfaceNumber, alternateSetting, epIn, epOut, packetSize}
    this.log = log;
    this.chunks = [];
    this.waiter = null;
    this.running = false;
    this.readerDone = null;
  }

  async claim() {
    const d = this.device;
    if (!d.opened) await d.open();
    if (d.configuration === null) await d.selectConfiguration(1);
    await d.claimInterface(this.iface.interfaceNumber);
    if (this.iface.alternateSetting !== 0)
      await d.selectAlternateInterface(this.iface.interfaceNumber, this.iface.alternateSetting);
    this.running = true;
    this.readerDone = this.readLoop();
  }

  async readLoop() {
    const len = Math.max(512, this.iface.packetSize || 512) * 8;
    while (this.running) {
      try {
        const r = await this.device.transferIn(this.iface.epIn, len);
        if (r.status === 'stall') {
          this.log('trace', '[!] IN endpoint stalled; clearing halt.');
          await this.device.clearHalt('in', this.iface.epIn);
          continue;
        }
        const bytes = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
        if (bytes.length === 0) { await sleep(2); continue; }
        this.chunks.push(Uint8Array.from(bytes));
        if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
      } catch (e) {
        if (this.running) this.log('warn', `USB read loop stopped: ${e.message}`);
        this.running = false;
      }
    }
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
  }

  async send(bytes) {
    const r = await this.device.transferOut(this.iface.epOut, Uint8Array.from(bytes));
    if (r.status !== 'ok' || r.bytesWritten !== bytes.length) {
      if (r.status === 'stall') await this.device.clearHalt('out', this.iface.epOut).catch(() => {});
      return false;
    }
    return true;
  }

  // Everything buffered, or whatever arrives within timeoutMs. Empty on timeout.
  async drain(timeoutMs) {
    if (!this.chunks.length && !this.running) {
      // Reader is gone (device unplugged / released): don't let callers spin.
      await sleep(Math.min(Math.max(timeoutMs, 0), 50));
      return new Uint8Array(0);
    }
    if (!this.chunks.length && timeoutMs > 0) {
      await new Promise((resolve) => {
        const t = setTimeout(() => { if (this.waiter === done) this.waiter = null; resolve(); }, timeoutMs);
        const done = () => { clearTimeout(t); resolve(); };
        this.waiter = done;
      });
    }
    if (!this.chunks.length) return new Uint8Array(0);
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of this.chunks) { out.set(c, o); o += c.length; }
    this.chunks = [];
    return out;
  }

  // USB printer class GET_DEVICE_ID (class request 0, wIndex = iface<<8 | alt).
  async deviceId() {
    const n = this.iface.interfaceNumber, alt = this.iface.alternateSetting;
    // Chrome checks that the low byte of wIndex names a claimed interface, so
    // the spec's (iface<<8|alt) only passes for interface 0. Try both forms.
    const indices = [...new Set([(n << 8) | alt, (n << 8) | n])];
    for (const index of indices) {
      try {
        const r = await this.device.controlTransferIn(
          { requestType: 'class', recipient: 'interface', request: 0, value: 0, index }, 2048);
        if (r.status === 'ok' && r.data.byteLength > 2) {
          const b = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
          const start = b[0] < 0x20 ? 2 : 0; // 2-byte big-endian length prefix
          return new TextDecoder().decode(b.subarray(start)).replace(/\0+$/, '');
        }
      } catch (e) {
        this.log('trace', `GET_DEVICE_ID with wIndex 0x${index.toString(16)} failed: ${e.message}`);
      }
    }
    return null;
  }

  async close() {
    this.running = false;
    try { await this.device.releaseInterface(this.iface.interfaceNumber); } catch {}
    try { await this.readerDone; } catch {}
    try { await this.device.close(); } catch {}
  }
}

// List interfaces worth trying: printer class (0x07) and vendor-specific (0xFF)
// with one bulk IN and one bulk OUT endpoint. Works before open(): descriptors
// come from enumeration, so it can show which interface needs the driver switch.
export function describeInterfaces(device) {
  const out = [];
  for (const cfg of device.configurations || []) {
    for (const itf of cfg.interfaces) {
      for (const alt of itf.alternates) {
        const bulkIn = alt.endpoints.find((e) => e.type === 'bulk' && e.direction === 'in');
        const bulkOut = alt.endpoints.find((e) => e.type === 'bulk' && e.direction === 'out');
        out.push({
          configurationValue: cfg.configurationValue,
          interfaceNumber: itf.interfaceNumber,
          alternateSetting: alt.alternateSetting,
          interfaceClass: alt.interfaceClass,
          interfaceSubclass: alt.interfaceSubclass,
          interfaceProtocol: alt.interfaceProtocol,
          name: alt.interfaceName || '',
          epIn: bulkIn?.endpointNumber, epOut: bulkOut?.endpointNumber,
          packetSize: bulkIn?.packetSize,
          usable: !!(bulkIn && bulkOut) && (alt.interfaceClass === 0x07 || alt.interfaceClass === 0xff),
          className: className(alt.interfaceClass, alt.interfaceSubclass, alt.interfaceProtocol),
        });
      }
    }
  }
  return out;
}

function className(c, s, p) {
  if (c === 0x07) return p === 0x04 ? 'Printer (IPP-over-USB)' : p === 0x02 ? 'Printer (bidirectional)' : 'Printer';
  if (c === 0xff) return 'Vendor-specific';
  if (c === 0x08) return 'Mass storage (card reader)';
  if (c === 0x03) return 'HID';
  return `Class 0x${c.toString(16).padStart(2, '0')}`;
}

// ---------------------------------------------------------------- D4 framer

// Offset of the first bytes that could begin a D4 packet: matching socket ids
// and a big-endian length >= 6. Same rule as upstream FindPacketStart.
function findPacketStart(buf) {
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] !== buf[i + 1]) continue;
    if (((buf[i + 2] << 8) | buf[i + 3]) >= 6) return i;
  }
  return buf.length > 3 ? buf.length - 3 : 0;
}

class D4Framer {
  constructor(transport, log) { this.t = transport; this.log = log; this.buf = []; this.sawHttp = false; this.received = []; }

  async readPacket(timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const start = findPacketStart(this.buf);
      if (start > 0) {
        this.log('trace', `[!] D4 resync: discarding ${start} leading byte(s).`);
        this.buf.splice(0, start);
      }
      if (this.buf.length >= 4) {
        const total = (this.buf[2] << 8) | this.buf[3];
        if (this.buf.length >= total) {
          const p = this.buf.splice(0, total);
          return { psid: p[0], ssid: p[1], credit: p[4], control: p[5], payload: p.slice(6) };
        }
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        if (this.buf.length) {
          this.log('trace', `[!] D4 framing: ${this.buf.length} buffered byte(s) never completed a packet; discarded.`);
          this.buf = [];
        }
        return null;
      }
      const chunk = await this.t.drain(Math.ceil(remaining));
      if (chunk.length) {
        if (!this.sawHttp && printable(chunk.slice(0, 5)) === 'HTTP/') {
          this.sawHttp = true;
          this.log('warn', 'This interface answered with HTTP (IPP-over-USB): it is the printer\'s IPP personality, not the maintenance channel.');
        }
        for (const b of chunk) this.buf.push(b);
        // Everything raw, for a status sent outside packet mode (findPlainStatus).
        if (this.received.length < 65536) for (const b of chunk) this.received.push(b);
      }
    }
  }
}

// ---------------------------------------------------------------- D4 session

export class D4Session {
  constructor(transport, log, opts = {}) {
    this.t = transport;
    this.log = log;
    this.o = {
      replyTimeoutMs: 3000, dataTimeoutMs: 3000, fragmentTimeoutMs: 250, maxReplyFragments: 16, heldReplyWindowMs: 250, serviceName: 'EPSON-CTRL',
      // Upstream ExecutorOptions: a session that can't be rebuilt is tried this
      // many times, waiting restartBackoffMs before the second and doubling.
      restartAttempts: 4, restartBackoffMs: 2000,
      ...opts,
    };
    // A D4 engine answered the EJL enter, so this interface speaks IEEE 1284.4
    // however the rest of the handshake went. Sticky across restarts (#68).
    this.enterAnswered = false;
    this.reset();
  }

  reset() {
    this.framer = new D4Framer(this.t, this.log);
    this.pending = [];
    this.started = false; this.closed = false; this.channelOpen = false;
    this.socket = SOCKET_EPSON_CTRL;
    this.mtuToPrinter = 0x40; this.mtuToHost = 0x100;
    this.sendCredit = 0; this.printerCredit = 0;
    this.lastError = '';
  }

  fail(msg) { this.lastError = msg; this.log('error', msg); return false; }

  async sendPacket(psid, ssid, payload, credit) {
    const total = payload.length + 6;
    const raw = [psid, ssid, (total >> 8) & 0xff, total & 0xff, credit, 0x00, ...payload];
    this.log('trace', `[OUT] D4 ${psid === 0 ? 'transaction' : 'data'} (${raw.length} B)\n${hex(raw)}`);
    if (!(await this.t.send(raw))) return this.fail('Transport failure while sending a D4 packet');
    return true;
  }

  absorb(pkt) {
    const isTx = pkt.psid === 0 && pkt.ssid === 0;
    if (!isTx) {
      if (this.printerCredit > 0) this.printerCredit--;
      this.sendCredit += pkt.credit;
      return;
    }
    const p = pkt.payload;
    if (!p.length) return;
    if (p[0] === (D4.CREDIT_REQUEST | D4.REPLY) && p.length >= 6) {
      this.sendCredit += (p[4] << 8) | p[5];
    } else if (p[0] === D4.CREDIT && p.length >= 5) {
      this.sendCredit += (p[3] << 8) | p[4];
    } else if (p[0] === D4.ERROR) {
      const code = p.length >= 4 ? p[3] : 0xff;
      this.lastError = `Printer sent a D4 error packet: 0x${code.toString(16).padStart(2, '0')} (${{ 1: 'malformed or unsupported packet', 2: 'channel not open', 3: 'no credit available', 4: 'resources unavailable' }[code] || 'unknown'})`;
      this.log('warn', this.lastError);
    }
  }

  logRx(pkt) {
    const isTx = pkt.psid === 0 && pkt.ssid === 0;
    this.log('trace', `[IN]  D4 ${isTx ? 'transaction' : 'data'} payload (${pkt.payload.length} B)\n${hex(pkt.payload)}${isTx ? '' : '\n  "' + printable(pkt.payload) + '"'}`);
  }

  async waitFor(replyCmd, timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const pkt = await this.framer.readPacket(Math.max(0, deadline - performance.now()));
      if (!pkt) return null;
      this.logRx(pkt);
      this.absorb(pkt);
      const isTx = pkt.psid === 0 && pkt.ssid === 0;
      if (isTx && pkt.payload.length) {
        if (pkt.payload[0] === replyCmd) return pkt;
        if (pkt.payload[0] === D4.ERROR) return null;
      } else if (!isTx && pkt.psid === this.socket) {
        this.pending.push(pkt);
      }
      if (deadline - performance.now() <= 0) return null;
    }
  }

  async waitForData(timeoutMs) {
    if (this.pending.length) return this.pending.shift();
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const pkt = await this.framer.readPacket(Math.max(0, deadline - performance.now()));
      if (!pkt) return null;
      this.logRx(pkt);
      this.absorb(pkt);
      if (!(pkt.psid === 0 && pkt.ssid === 0) && pkt.psid === this.socket) return pkt;
      if (deadline - performance.now() <= 0) return null;
    }
  }

  // EJL enter -> Init -> GetSocketID("EPSON-CTRL") -> OpenChannel.
  async start() {
    this.log('trace', `[OUT] EJL enter (${EJL_ENTER.length} B)\n${hex(EJL_ENTER)}`);
    if (!(await this.t.send(EJL_ENTER))) return this.fail('Transport failure while sending the EJL enter packet');
    const pre = await this.framer.readPacket(this.o.replyTimeoutMs);
    if (pre) {
      this.logRx(pre);
      // The EJL enter is itself a transaction whose command byte is the 'E'
      // of "EJL", so a D4 engine answers it 0xC5 like any other command.
      if (pre.psid === 0 && pre.ssid === 0 && pre.payload.length && pre.payload[0] === (D4.EJL_ENTER | D4.REPLY))
        this.enterAnswered = true;
      this.absorb(pre);
    }

    if (!(await this.sendPacket(0, 0, [D4.INIT, D4.INIT_REVISION], 1))) return false;
    const init = await this.waitFor(D4.INIT | D4.REPLY, this.o.replyTimeoutMs);
    if (!init) return this.fail(this.lastError || 'Printer did not answer the D4 Init transaction');
    if (init.payload.length >= 2 && init.payload[1] !== 0) return this.fail(`D4 Init rejected: result 0x${init.payload[1].toString(16)}`);

    if (!(await this.sendPacket(0, 0, [D4.GET_SOCKET_ID, ...ascii(this.o.serviceName)], 1))) return false;
    const sock = await this.waitFor(D4.GET_SOCKET_ID | D4.REPLY, this.o.replyTimeoutMs);
    if (sock && sock.payload.length >= 3 && sock.payload[1] === 0 && sock.payload[2] !== 0) {
      this.socket = sock.payload[2];
      this.log('info', `GetSocketID("${this.o.serviceName}") -> socket ${this.socket}`);
    } else {
      this.socket = SOCKET_EPSON_CTRL;
      this.log('info', `GetSocketID not answered; using well-known socket ${this.socket}`);
    }

    const s = this.socket;
    if (!(await this.sendPacket(0, 0, [D4.OPEN_CHANNEL, s, s, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00], 1))) return false;
    const open = await this.waitFor(D4.OPEN_CHANNEL | D4.REPLY, this.o.replyTimeoutMs);
    if (!open) return this.fail(this.lastError || 'Printer did not answer OpenChannel (no channel-open reply)');
    const op = open.payload;
    if (op.length >= 2 && op[1] !== 0) return this.fail(`OpenChannel rejected: result 0x${op[1].toString(16)}`);
    if (op.length >= 8) {
      const toPrinter = (op[4] << 8) | op[5], toHost = (op[6] << 8) | op[7];
      if (toPrinter >= 7) this.mtuToPrinter = toPrinter;
      if (toHost >= 7) this.mtuToHost = toHost;
    }
    if (op.length >= 10) this.sendCredit += (op[8] << 8) | op[9];
    this.channelOpen = true;
    this.log('info', `D4 channel open on socket ${s}: MTU ${this.mtuToPrinter} to printer / ${this.mtuToHost} to host, send credit ${this.sendCredit}`);

    this.pending = [];
    this.started = true;
    await this.discardHeldReplies();
    return true;
  }

  // A reply the printer could not deliver in an earlier session arrives the
  // moment any session grants credit; drop it so answers don't shift by one.
  async discardHeldReplies() {
    for (let i = 0; i < 32; i++) {
      if (!(await this.ensurePrinterCredit())) { this.lastError = ''; return; }
      const stale = await this.waitForData(this.o.heldReplyWindowMs);
      if (!stale) return;
      this.log('warn', `Discarded a reply held over from an earlier session (${stale.payload.length} B).`);
    }
  }

  async ensurePrinterCredit() {
    if (this.printerCredit > 0) return true;
    if (!(await this.sendPacket(0, 0, [D4.CREDIT, this.socket, this.socket, 0x00, 0x01], 1))) return false;
    const r = await this.waitFor(D4.CREDIT | D4.REPLY, this.o.replyTimeoutMs);
    if (!r) return this.fail(this.lastError || 'Printer did not acknowledge a credit grant');
    if (r.payload.length >= 2 && r.payload[1] !== 0) return this.fail(`Credit grant rejected: result 0x${r.payload[1].toString(16)}`);
    this.printerCredit += 1;
    return true;
  }

  async ensureSendCredit() {
    if (this.sendCredit > 0) return true;
    if (!(await this.sendPacket(0, 0, [D4.CREDIT_REQUEST, this.socket, this.socket, 0xff, 0xff, 0x00, 0x01], 1))) return false;
    const r = await this.waitFor(D4.CREDIT_REQUEST | D4.REPLY, this.o.replyTimeoutMs);
    if (!r) return this.fail(this.lastError || 'Printer never granted send credit (flow control stalled)');
    if (this.sendCredit <= 0) return this.fail('Printer answered the credit request but granted zero credit');
    return true;
  }

  async sendData(payload) {
    if (!this.channelOpen) return this.fail('sendData before the channel was opened');
    const mtu = this.mtuToPrinter > 6 ? this.mtuToPrinter - 6 : 1;
    let off = 0;
    do {
      const chunk = payload.slice(off, off + mtu);
      if (!(await this.ensureSendCredit())) return false;
      if (!(await this.sendPacket(this.socket, this.socket, chunk, 0x00))) return false;
      this.sendCredit -= 1;
      off += chunk.length;
    } while (off < payload.length);
    return true;
  }

  // One EPSON-CTRL command out, its (possibly fragmented) reply back.
  // Returns the reply payload bytes, or null when nothing came.
  async exchange(payload) {
    if (!(await this.ensurePrinterCredit())) return null;
    if (!(await this.sendData(payload))) return null;
    const reply = [];
    const mtu = this.mtuToHost > 6 ? this.mtuToHost - 6 : 1;
    for (let frag = 0; frag < this.o.maxReplyFragments; frag++) {
      const pkt = await this.waitForData(frag === 0 ? this.o.dataTimeoutMs : this.o.fragmentTimeoutMs);
      if (!pkt) {
        if (frag === 0) { if (!this.lastError) this.lastError = 'The printer did not answer on the EPSON-CTRL data channel'; return null; }
        break;
      }
      reply.push(...pkt.payload);
      if ((pkt.control & 1) || pkt.payload.length < mtu) return reply;
      if (!(await this.ensurePrinterCredit())) break;
    }
    return reply;
  }

  async close() {
    if (this.closed || !this.started) return;
    this.closed = true;
    const timeout = Math.min(this.o.replyTimeoutMs, 500);
    if (this.channelOpen) {
      if (await this.sendPacket(0, 0, [D4.CLOSE_CHANNEL, this.socket, this.socket], 1))
        await this.waitFor(D4.CLOSE_CHANNEL | D4.REPLY, timeout);
      this.channelOpen = false;
    }
    if (await this.sendPacket(0, 0, [D4.EXIT], 1)) await this.waitFor(D4.EXIT | D4.REPLY, timeout);
  }

  // A fresh session isn't always there for the asking: the printer that lost
  // the reply may still be busy (upstream #39: an L365 ignored OpenChannel for
  // 8 s, then recovered). So retries are spaced by a doubling wait
  // (upstream RestartWithBackoff).
  async restart() {
    this.log('warn', 'An exchange drew no reply; starting a fresh D4 session (its Init resets both credit counts).');
    let waitMs = this.o.restartBackoffMs;
    for (let attempt = 1; attempt <= this.o.restartAttempts; attempt++) {
      if (attempt > 1) {
        if (attempt === 2) this.log('warn', 'The printer stopped answering - waiting for it to come back...');
        this.log('trace', `No channel yet (${this.lastError}). Waiting ${waitMs} ms before fresh session attempt ${attempt} of ${this.o.restartAttempts}.`);
        await sleep(waitMs);
        waitMs *= 2;
      }
      await this.close().catch(() => {});
      this.reset();
      if (await this.start()) return true;
    }
    return false;
  }

  // The first handshake. An interface whose D4 engine answered the EJL enter
  // has paused when the rest of the handshake fails, not refused: an EP-706A
  // left two back-to-back Inits unanswered and answered again two seconds
  // later (upstream #68). Such an interface gets the restart's spaced
  // attempts; one that never answered in D4 fails fast.
  async open() {
    if (await this.start()) return true;
    if (!this.enterAnswered) return false;
    this.log('warn', 'This interface answered in IEEE 1284.4 framing, so its failed handshake is a pause. Waiting for it to come back...');
    let waitMs = this.o.restartBackoffMs;
    for (let attempt = 2; attempt <= this.o.restartAttempts; attempt++) {
      this.log('trace', `Waiting ${waitMs} ms before fresh session attempt ${attempt} of ${this.o.restartAttempts}.`);
      await sleep(waitMs);
      waitMs *= 2;
      await this.close().catch(() => {});
      this.reset();
      if (await this.start()) return true;
    }
    return false;
  }
}

// ---------------------------------------------------------------- JIG mode

// The keyless "JIG mode" of Epson's 2008-2012 entry-level platform (SX110 and
// its TX/NX twins; database "access": "jig"). These printers don't take the
// keyed '||' command; they're read and written in an ESC/P2 remote mode named
// JIGMODE, outside IEEE 1284.4 packet mode (upstream jig.h, discussion #48).

// Leaves IEEE 1284.4 packet mode for plain bytes (the spaces variant the SX110 takes).
export const LEAVE_PACKET_MODE = [0x00, 0x00, 0x00, 0x1b, 0x01, ...ascii('@EJL 1284.4\n@EJL     \n')];
const D4_INIT_RAW = [0x00, 0x00, 0x00, 0x08, 0x01, 0x00, D4.INIT, D4.INIT_REVISION];
const JIG_ENTER = [0x1b, 0x28, 0x52, 0x08, 0x00, 0x00, ...ascii('JIGMODE')]; // ESC ( R 08 00 00 "JIGMODE"
const JIG_EXIT = [0x4a, 0x47, 0x1b, 0x00, 0x00, 0x00];                      // "JG" ESC 00 00 00
// Upstream ExecutorOptions defaults.
export const JIG_TIMING = { handshakeMs: 2000, ackMs: 500, drainMs: 250, attempts: 3, retryDelayMs: 200 };

// "JGPG" 05 00, address high byte, low byte, 00, then a byte count of 1 (LE).
export function jigReadPacket(address) {
  return [...ascii('JGPG'), 0x05, 0x00, (address >> 8) & 0xff, address & 0xff, 0x00, 0x01, 0x00];
}

// The byte from a "JGPG" <len LE> <byte> reply, or null when there's no complete one.
export function parseJigReadReply(raw) {
  if (!raw) return null;
  const at = indexOfSeq(raw, [0x4a, 0x47, 0x50, 0x47]);
  if (at < 0 || at + 7 > raw.length) return null;
  const len = raw[at + 4] | (raw[at + 5] << 8);
  if (len < 1 || at + 6 + len > raw.length) return null;
  return raw[at + 6];
}

// One packet out; with timeoutMs >= 0, whatever answers it (a reply split
// across reads is joined). { sent, reply }.
export async function jigExchange(t, log, packet, what, timeoutMs) {
  log('trace', `[OUT] JIG ${what} (${packet.length} B)\n${hex(packet)}`);
  const sent = await t.send(packet);
  if (!sent || timeoutMs < 0) return { sent, reply: new Uint8Array(0) };
  let reply = await t.drain(timeoutMs);
  while (reply.length) {
    const more = await t.drain(0);
    if (!more.length) break;
    const joined = new Uint8Array(reply.length + more.length);
    joined.set(reply); joined.set(more, reply.length);
    reply = joined;
  }
  if (reply.length) log('trace', `[IN]  JIG reply (${reply.length} B)\n${hex(reply)}`);
  return { sent, reply };
}

// Into packet mode, out of it again, then JIGMODE (upstream jig.cpp Enter).
// { entered, answered, silent, error }.
export async function enterJig(t, log) {
  const e = { entered: false, answered: false, silent: false, error: '' };
  await t.drain(0); // nothing left over from an earlier session may pass for a reply
  const ejl = await jigExchange(t, log, EJL_ENTER, 'EJL enter', JIG_TIMING.handshakeMs);
  if (!ejl.sent) { e.error = 'Transport failure while entering IEEE 1284.4 mode'; return e; }
  const init = await jigExchange(t, log, D4_INIT_RAW, 'D4 Init', JIG_TIMING.handshakeMs);
  const leave = init.sent ? await jigExchange(t, log, LEAVE_PACKET_MODE, 'leave packet mode', JIG_TIMING.handshakeMs) : { sent: false };
  if (!leave.sent) { e.error = 'Transport failure while leaving IEEE 1284.4 mode'; return e; }
  if (!ejl.reply.length && !init.reply.length && !leave.reply.length) {
    e.silent = true;
    e.error = 'Printer is not responding on this interface (no reply to EJL, D4 Init or the packet-mode exit).';
    return e;
  }
  e.answered = true;
  // Nothing answers this; the first read follows straight behind it.
  if (!(await jigExchange(t, log, JIG_ENTER, 'enter JIGMODE', -1)).sent) { e.error = 'Transport failure while entering JIG mode'; return e; }
  e.entered = true;
  return e;
}

export async function leaveJig(t, log) { await jigExchange(t, log, JIG_EXIT, 'exit', -1); }

// One JIG read session (upstream jig::RunReadSession). Read only.
// { values: Map(addr -> byte|null), answered, error }.
async function readJigValues(t, log, addrs, onProgress) {
  const out = { values: new Map(addrs.map((a) => [a, null])), answered: false, error: null };
  const e = await enterJig(t, log);
  out.answered = e.answered;
  if (!e.entered) { out.error = e.error; return out; }
  let allAnswered = true;
  for (let i = 0; i < addrs.length; i++) {
    const a = addrs[i];
    onProgress(i, addrs.length, a);
    const { sent, reply } = await jigExchange(t, log, jigReadPacket(a), 'read', JIG_TIMING.ackMs);
    if (!sent) { out.error = `Transport failure during JIG read ${i + 1}`; return out; }
    const v = parseJigReadReply(reply);
    out.values.set(a, v);
    if (v === null) {
      allAnswered = false;
      log('warn', `EEPROM[${a}] not read: no JIG reply`);
      // The very first read going unanswered means JIG mode never came up: asking
      // the rest would only add a timeout each.
      if (i === 0) {
        out.error = 'The printer did not answer a JIG read: it does not seem to take JIG mode.';
        await leaveJig(t, log);
        return out;
      }
    } else {
      log('info', `EEPROM[0x${a.toString(16).padStart(3, '0')}] (${a}) = 0x${v.toString(16).padStart(2, '0')} (${v}) [JIG]`);
    }
  }
  onProgress(addrs.length, addrs.length);
  await leaveJig(t, log);
  if (!allAnswered) out.error = 'Some JIG reads drew no reply.';
  return out;
}

// readPrinter for a JIG model (upstream Session::ReadJigStateFor): the status
// report over a normal D4 session (it takes no key), then the bytes in JIG mode.
// The info bytes and firmware query are keyed reads, so they're not asked.
async function readJigPrinter(transport, model, log, onProgress, addresses) {
  const session = new D4Session(transport, log);
  const result = { status: null, statusRaw: null, values: new Map(), answers: {}, error: null, handshake: false, firmware: '', info: null, infoValues: null, jig: true };
  try {
    if (!(await session.open())) {
      result.error = session.framer.sawHttp
        ? 'This interface speaks IPP-over-USB (HTTP), not IEEE 1284.4. Pick another interface.'
        : `Printer is not responding to the IEEE 1284.4 handshake (${session.lastError}) - wrong USB interface or unsupported model.`;
      return result;
    }
    result.handshake = true;
    const st = await exchangeWithRetry(session, statusQuery(), log);
    if (st) { result.statusRaw = st; result.status = parseStatus(st); }
  } finally {
    await session.close().catch(() => {});
  }

  log('info', `${model.name} is read in JIG mode (no read key).`);
  const addrs = (addresses || addressesToRead(model)).filter((a) => a <= model.mem_high);
  const r = await readJigValues(transport, log, addrs, onProgress);
  result.values = r.values;
  for (const [a, v] of r.values) result.answers[a] = v === null ? { kind: 'silent' } : { kind: 'value', value: v };
  if (r.error) { result.error = r.error; log('warn', r.error); }
  return result;
}

// ---------------------------------------------------------------- commands

export function statusQuery() { return [0x73, 0x74, 0x01, 0x00, 0x01]; } // 'st' len=1 0x01
export function versionQuery() { return [0x76, 0x69, 0x01, 0x00, 0x00]; } // 'vi' len=1 0x00 (firmware)

// 'vi:00:<text>;' -> '<text>'; '' on a refusal or another shape.
export function parseVersion(payload) {
  if (!payload || !payload.length) return '';
  const text = String.fromCharCode(...payload);
  const vi = text.indexOf('vi:');
  if (vi < 0) return '';
  let body = vi + 3;
  if (body + 3 <= text.length && text[body + 2] === ':') body += 3;
  const end = text.indexOf(';', body);
  if (end < 0) return '';
  const v = text.slice(body, end);
  if (v === 'NA' || v === 'NG') return '';
  return v.replace(/[^\x20-\x7e]/g, '');
}

export function eepromReadCommand(rkey, address, addressLength) {
  const c = CMD_EEPROM_READ, notC = ~c & 0xff, shiftC = ((c >> 1) & 0x7f) | ((c << 7) & 0x80);
  const inner = [rkey & 0xff, (rkey >> 8) & 0xff, c, notC, shiftC, address & 0xff];
  if (addressLength !== 1) inner.push((address >> 8) & 0xff);
  return [PIPE, PIPE, inner.length & 0xff, (inner.length >> 8) & 0xff, ...inner];
}

// ---------------------------------------------------------------- parsers

const STATE = { 0: 'ERROR', 1: 'SELF PRINTING', 2: 'BUSY', 3: 'WAITING', 4: 'IDLE', 5: 'PAUSE', 6: 'INK DRYING', 7: 'CLEANING', 8: 'FACTORY SHIPMENT', 9: 'MOTOR DRIVE OFF', 10: 'SHUTDOWN', 11: 'WAIT PAPER INIT', 12: 'INIT PAPER', 15: 'NOZZLE CHECK', 17: 'CHARGING' };
const ERROR = { 0: 'FATAL', 1: 'INTERFACE', 4: 'PAPER JAM', 5: 'INK OUT', 6: 'PAPER OUT', 10: 'PAPER SIZE', 12: 'PAPER PATH', 16: 'SERVICE REQUEST', 18: 'DOUBLE FEED', 26: 'INK COVER OPEN', 34: 'NO MAINTENANCE BOX', 37: 'COVER OPEN', 41: 'NO TRAY', 42: 'CARD LOADING', 43: 'CD/DVD CONFIG', 44: 'CARTRIDGE OVERFLOW', 54: 'MAINTENANCE BOX COVER OPEN', 55: 'SCANNER OPEN' };
const INK = ['Black', 'Cyan', 'Magenta', 'Yellow', 'Light Cyan', 'Light Magenta', 'Dark Yellow', 'Gray', 'Light Black', 'Red', 'Blue', 'Gloss Optimizer', 'Light Gray', 'Orange'];

function decodeLevel(raw) {
  if (raw === 110) return { level: null, status: 'MISSING' };
  if (raw === 105) return { level: null, status: 'UNKNOWN' };
  if (raw < 0 || raw > 100) return { level: null, status: 'FAIL' };
  return { level: raw, status: raw === 0 ? 'EMPTY' : 'OK' };
}

function indexOfSeq(bytes, seq, from = 0) {
  outer: for (let i = from; i + seq.length <= bytes.length; i++) {
    for (let j = 0; j < seq.length; j++) if (bytes[i + j] !== seq[j]) continue outer;
    return i;
  }
  return -1;
}

// A '@BDC ST2' report the printer sent by itself, outside packet mode (an
// L3060 does about once a second while it works through print data). One
// inside a D4 data packet is skipped: that is a normal reply. The last
// complete one wins; [] when there is none. Upstream d4::FindPlainStatus.
export function findPlainStatus(received) {
  const prefix = ascii('@BDC ST2\r\n');
  let found = [];
  for (let at = indexOfSeq(received, prefix); at >= 0; at = indexOfSeq(received, prefix, at + 1)) {
    const lengthAt = at + prefix.length;
    if (lengthAt + 2 > received.length) break;
    const end = lengthAt + 2 + (received[lengthAt] | (received[lengthAt + 1] << 8));
    if (end > received.length) break;
    const framed = at >= 6 && received[at - 6] === received[at - 5] && received[at - 6] !== 0
      && received[at - 1] <= 1 && ((received[at - 4] << 8) | received[at - 3]) >= 6 + prefix.length + 2;
    if (!framed) found = received.slice(at, end);
  }
  return found;
}

// '@BDC ST2\r\n' + LE length + [header, len, data...] fields.
export function parseStatus(payload) {
  const status = { valid: false, state: null, stateCode: null, error: null, errorCode: null, inks: [], maintenanceBox: null, serial: '', cleaningSeconds: null, truncated: false };
  const pos = indexOfSeq(payload, ascii('@BDC ST2\r\n'));
  if (pos < 0) return status;
  let i = pos + 10;
  if (i + 2 > payload.length) return status;
  const end = Math.min(i + 2 + (payload[i] | (payload[i + 1] << 8)), payload.length);
  i += 2;
  let decoded = 0;
  while (i + 2 <= end) {
    const h = payload[i], len = payload[i + 1];
    i += 2;
    if (i + len > end) { status.truncated = true; break; }
    const f = payload.slice(i, i + len);
    let known = true;
    switch (h) {
      case 0x01: if (len) { status.stateCode = f[0]; status.state = STATE[f[0]] || 'UNKNOWN STATE'; } break;
      case 0x02: if (len) { status.errorCode = f[0]; status.error = ERROR[f[0]] || 'UNKNOWN ERROR'; } break;
      case 0x0c: if (len >= 2) status.cleaningSeconds = f[0] | (f[1] << 8); else known = false; break; // cleaning time, LE seconds
      case 0x0d: if (len) status.maintenanceBox = decodeLevel(f[0]); break;
      case 0x0f:
        if (len && f[0] >= 3) for (let o = 1; o + f[0] <= len; o += f[0])
          status.inks.push({ color: INK[f[o + 1]] || `Ink ${f[o + 1]}`, code: f[o + 1], ...decodeLevel(f[o + 2]) });
        break;
      case 0x40: status.serial = Array.from(f, (b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '')).join(''); break;
      default: known = false;
    }
    if (known && len) decoded++;
    i += len;
  }
  status.valid = decoded > 0;
  return status;
}

// '@BDC PS\r\n ... :41:HH;'  or  '... EE:AAVV;' / '... EE:AAAAVV;'
// Returns {kind:'value', value} | {kind:'refused'|'empty'|'silent'|'other'}.
export function parseEepromRead(payload, expectedAddress) {
  if (!payload || !payload.length) return { kind: 'silent' };
  const text = String.fromCharCode(...payload);
  const prefix = text.indexOf('@BDC PS\r\n');
  if (prefix >= 0) {
    const byteAt = (p) => { const v = parseInt(text.substr(p, 2), 16); return /^[0-9a-fA-F]{2}$/.test(text.substr(p, 2)) ? v : null; };
    const m = text.indexOf(':41:', prefix);
    if (m >= 0) { const v = byteAt(m + 4); if (v !== null) return { kind: 'value', value: v }; }
    const ee = text.indexOf('EE:', prefix);
    if (ee >= 0) {
      const body = ee + 3, term = text.indexOf(';', body);
      const digits = term - body;
      if (term > 0 && (digits === 4 || digits === 6)) {
        const addrBytes = (digits - 2) / 2;
        let addr = 0;
        for (let k = 0; k < addrBytes; k++) { const b = byteAt(body + k * 2); if (b === null) return { kind: 'other', text }; addr = (addr << 8) | b; }
        const v = byteAt(body + addrBytes * 2);
        if (v !== null && !(expectedAddress >= 0 && (addrBytes === 2 || expectedAddress <= 0xff) && expectedAddress !== addr))
          return { kind: 'value', value: v };
      }
    }
  }
  const trimmed = text.replace(/[\f\r\n \0]+$/, '');
  if (!trimmed) return { kind: 'silent' };
  if (trimmed.includes(':41:NA;')) return { kind: 'refused', text: trimmed };
  if (trimmed === '||:;') return { kind: 'empty', text: trimmed };
  return { kind: 'other', text: trimmed };
}

// ---------------------------------------------------------------- database

// Schema 4: an entry may name a shared 'spec' and override parts of it
// (shallow merge, as upstream ResolveSpecInheritance).
export function resolveModel(db, name) {
  const models = db.models || db;
  // Keyless (JIG) models sit in their own root object so pre-1.6 loaders never
  // take them for keyed models with a key of zero (upstream database.cpp).
  const raw = Object.hasOwn(models, name) ? models[name] : db.keyless_models?.[name];
  if (!raw || typeof raw !== 'object') return null;
  const spec = raw.spec && db.specs ? db.specs[raw.spec] : null;
  const m = spec ? { ...spec, ...raw } : { ...raw };
  delete m.spec;
  m.name = name;
  m.rlen = m.rlen ?? 2;
  m.mem_high = m.mem_high ?? 2047;
  m.jig = m.access === 'jig'; // keyless: read and written in JIG mode
  return m;
}

export function modelNames(db) {
  const names = Object.keys(db.models || db).filter((k) => k !== 'specs' && k !== 'schema_version' && k !== 'keyless_models');
  const keyed = new Set(names);
  return [...names, ...Object.keys(db.keyless_models || {}).filter((k) => !keyed.has(k))];
}

// Best database match for a device ID / product string such as
// "MFG:EPSON;CMD:...;MDL:L3210 Series;..." or "L3210 Series".
// `db` may also be a plain array of model names (the split database's index).
export function matchModel(db, text) {
  if (!text) return null;
  const mdl = (/MDL:([^;]+)/i.exec(text)?.[1] || text).toUpperCase().replace(/\s+SERIES\b/, '').replace(/^EPSON\s+/, '').trim();
  const names = Array.isArray(db) ? db : modelNames(db);
  const norm = (s) => s.toUpperCase().replace(/[\s-]+/g, '');
  const exact = names.find((n) => norm(n) === norm(mdl));
  if (exact) return exact;
  // Longest model key contained in the reported name.
  return names.filter((n) => norm(mdl).includes(norm(n))).sort((a, b) => b.length - a.length)[0] || null;
}

function shiftOf(mask) { let s = 0; while (mask && !(mask & 1)) { mask >>= 1; s++; } return s; }

export function counterSpecs(model) {
  const out = [];
  for (const g of model.pad_groups || []) {
    for (const c of g.counters || []) {
      const bytes = [];
      let plain = 0;
      for (const b of c.bytes || []) {
        if (typeof b === 'number') { if (plain > 3) continue; bytes.push({ addr: b, mask: 0xff, weight: 2 ** (8 * plain) }); plain++; }
        else if (b && typeof b === 'object') { const mask = b.mask ?? 255; if (mask) bytes.push({ addr: b.addr ?? 0, mask, weight: b.weight ?? 1 }); }
      }
      if (bytes.length) out.push({ desc: c.desc || g.desc, max: c.max || 0, bytes });
    }
  }
  return out;
}

export function evaluateCounter(spec, values) {
  let value = 0, complete = true;
  for (const b of spec.bytes) {
    const raw = values.get(b.addr);
    if (raw === undefined || raw === null) { complete = false; continue; }
    value += ((raw & b.mask) >> shiftOf(b.mask)) * b.weight;
  }
  const percent = complete && spec.max ? Math.floor((value * 100) / spec.max) : null;
  return { desc: spec.desc, value, max: spec.max, complete, percent };
}

// Every address the status view needs: counter bytes first, then the rest of
// the pad-group bytes, then 'close' flag bytes. Read only.
export function addressesToRead(model) {
  const set = new Set();
  for (const s of counterSpecs(model)) for (const b of s.bytes) set.add(b.addr);
  for (const g of model.pad_groups || []) for (const a of g.addresses || []) set.add(a);
  for (const c of model.close || []) if (typeof c.addr === 'number') set.add(c.addr);
  return [...set].filter((a) => a <= model.mem_high);
}

// Database 1.6 info fields (upstream ParseMaintenanceFacts). Malformed data
// costs the info, never the model.
function addrList(v) { return Array.isArray(v) ? v.filter((a) => Number.isInteger(a) && a >= 0 && a <= 0xffff) : []; }
export function infoSpec(model) {
  try {
    return {
      serial: addrList(model.serial),
      report: (Array.isArray(model.report) ? model.report : [])
        .filter((r) => r && typeof r.key === 'string')
        .map((r) => ({ key: r.key, addresses: addrList(r.addresses) }))
        .filter((r) => r.addresses.length && r.addresses.length <= 4),
      firstUse: addrList(model.first_use),
      fatal: (Array.isArray(model.fatal) ? model.fatal : [])
        .filter((f) => f && typeof f === 'object')
        .map((f) => ({ kind: typeof f.kind === 'string' ? f.kind : 'general', slot: Number.isInteger(f.slot) ? f.slot : 1, addresses: addrList(f.addresses) }))
        .filter((f) => f.addresses.length && f.addresses.length <= 2),
    };
  } catch { return { serial: [], report: [], firstUse: [], fatal: [] }; }
}

// Read-only info addresses, minus what this model's address field can't name.
export function infoAddresses(model, haveSerial) {
  const s = infoSpec(model);
  const set = new Set();
  if (!haveSerial) s.serial.forEach((a) => set.add(a));
  s.report.forEach((r) => r.addresses.forEach((a) => set.add(a)));
  s.firstUse.forEach((a) => set.add(a));
  s.fatal.forEach((f) => f.addresses.forEach((a) => set.add(a)));
  return [...set].filter((a) => a <= model.mem_high && !(model.rlen === 1 && a > 0xff)).sort((a, b) => a - b);
}

// Big-endian over `addresses` (first = most significant byte), or null if any is missing.
// The database's report / first_use / fatal lists are written most significant first:
// 1766 of 1865 multi-byte report lists run high address -> low ([755, 754, 753, 752]),
// all 2060 fatal lists do, and lists like [475, 474, 472, 473] only make sense by position.
// Upstream 1.6.0 (info.cpp) reads them little-endian, which on a real L5598 gave
// 245,366,784 pages (0x0EA00000); read this way the same bytes say 40,974 (0xA00E).
// Pad counter `bytes` are a different field and stay little-endian (confirmed on an L3210).
function bigEndian(addresses, values) {
  let v = 0;
  for (const a of addresses) {
    const raw = values.get(a);
    if (raw === null || raw === undefined) return null;
    v = v * 256 + raw;
  }
  return v;
}

// upstream info::Read, decoded from values already read (byte order: see bigEndian).
export function decodeInfo(model, values, statusSerial) {
  const s = infoSpec(model);
  const info = { serial: statusSerial || '', serialSource: statusSerial ? 'status' : '', counters: [], firstUse: null, fatal: [] };
  if (!info.serial && s.serial.length) {
    let serial = '', whole = true;
    for (const a of s.serial) {
      const c = values.get(a);
      if (c === null || c === undefined) { whole = false; break; }
      if (c >= 0x20 && c <= 0x7e) serial += String.fromCharCode(c);
    }
    if (whole && serial) { info.serial = serial; info.serialSource = 'eeprom'; }
  }
  info.counters = s.report.map((r) => ({ key: r.key, value: bigEndian(r.addresses, values) }));
  if (s.firstUse.length) info.firstUse = bigEndian(s.firstUse, values);
  info.fatal = s.fatal.map((f) => ({ kind: f.kind, slot: f.slot, code: bigEndian(f.addresses, values) }));
  return info;
}

// ---------------------------------------------------------------- high level

// Opens one D4 session, reads the status report and each address, closes.
// onProgress(i, total) for the UI. Never writes.
// opts.info: also read the firmware version and the database's info bytes
// (serial, page/cleaning counters, fatal error log) into result.info.
export async function readPrinter(transport, model, log, onProgress = () => {}, addresses = null, opts = {}) {
  if (model.jig) return readJigPrinter(transport, model, log, onProgress, addresses);
  if (!model.rkey) throw new Error(`${model.name} has no read key in the database (a Replay model?)`);
  const session = new D4Session(transport, log);
  const result = { status: null, statusRaw: null, values: new Map(), answers: {}, error: null, handshake: false, firmware: '', info: null, infoValues: null };
  try {
    if (!(await session.open())) {
      result.error = session.framer.sawHttp
        ? 'This interface speaks IPP-over-USB (HTTP), not IEEE 1284.4. Pick another interface.'
        : `Printer is not responding to the IEEE 1284.4 handshake (${session.lastError}) - wrong USB interface or unsupported model.`;
      return result;
    }
    result.handshake = true;

    const st = await exchangeWithRetry(session, statusQuery(), log);
    if (st) { result.statusRaw = st; result.status = parseStatus(st); }

    const infoAddrs = opts.info ? infoAddresses(model, !!(result.status && result.status.serial)) : [];

    const addrs = addresses || addressesToRead(model);
    const main = new Set(addrs);
    const all = [...addrs, ...infoAddrs.filter((a) => !main.has(a))];
    result.infoValues = new Map();
    for (let i = 0; i < all.length; i++) {
      const a = all[i];
      const target = main.has(a) ? result.values : result.infoValues;
      // A session that could not be rebuilt stays dead: don't wait out the
      // restart backoff once per remaining address.
      if (session.gaveUp) { target.set(a, null); result.answers[a] = { kind: 'silent' }; continue; }
      onProgress(i, all.length, a);
      const reply = await exchangeWithRetry(session, eepromReadCommand(model.rkey, a, model.rlen), log);
      const ans = parseEepromRead(reply, a);
      result.answers[a] = ans;
      target.set(a, ans.kind === 'value' ? ans.value : null);
      if (ans.kind === 'value') log('info', `EEPROM[0x${a.toString(16).padStart(3, '0')}] (${a}) = 0x${ans.value.toString(16).padStart(2, '0')} (${ans.value})`);
      else log('warn', `EEPROM[${a}] not read: ${ans.kind}${ans.text ? ` "${ans.text}"` : ''}`);
    }
    onProgress(all.length, all.length);

    if (opts.info) {
      // Last in the session: a printer that ignores 'vi' can't shift the
      // answers of any read after it.
      if (!session.gaveUp) {
        result.firmware = parseVersion(await session.exchange(versionQuery()));
        if (result.firmware) log('info', `Firmware: ${result.firmware}`);
      }
      result.info = decodeInfo(model, new Map([...result.infoValues, ...result.values]), result.status && result.status.serial);
    }
  } finally {
    await session.close().catch(() => {});
  }
  return result;
}

async function exchangeWithRetry(session, payload, log, attempts = 3) {
  for (let a = 1; a <= attempts; a++) {
    if (a > 1) {
      await sleep(250 * a);
      if (!(await session.restart())) { session.gaveUp = true; log('error', `Could not reopen a D4 session: ${session.lastError}`); return null; }
    }
    const reply = await session.exchange(payload);
    if (reply && reply.length) return reply;
    if (/Transport failure/.test(session.lastError)) return null;
    log('warn', `Query drew no reply (attempt ${a}/${attempts}).`);
  }
  return null;
}
