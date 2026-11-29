# Technical notes

Details behind [EWR WebUSB](../README.md). Ported from
[RxNaison/Epson-Waste-Reset](https://github.com/RxNaison/Epson-Waste-Reset) **v1.6.1** (commit `3aa1721`, plus `main` up to `ba02f8f`;
first ported from `f9d4811` / v1.5.1, then `662401c` / v1.6.0).

## Files

| File | What it is |
| --- | --- |
| `js/ewr-core.js` | WebUSB transport, IEEE 1284.4 (D4) session, status/EEPROM-read commands and parsers, counter math. Port of `d4session.cpp`, `generator.cpp`, `status.cpp`. |
| `js/ewr-reset.js` | Reset lifecycle, ported from upstream `session.cpp`: preflight read, blocker/model gates, confirm, writes each confirmed with `:42:OK;` (alternate key on `:42:NG;` or `:42:NA;`, or when writes are acknowledged and dropped), commit (`close` ops), read-back verification. |
| `js/ewr-maintenance.js` | Nozzle check, head cleaning and power cleaning. Port of upstream `maintenance.cpp` and `remote_mode.cpp`: preflight, gate, one confirm, the command sent once, then the printer watched until it's idle again. |
| `index.html`, `js/app.js` | The page: a dashboard with a staircase gauge per pad counter, ink-tank levels, status tiles, and the reset and maintenance panels. Also the browser check and the safety notice. |
| `css/style.css` | All page styles, light and dark theme. |
| `img/` | Browser logos for the compatibility dialog, and the 1200×630 link-preview banner. |
| `data/database.json` | Upstream printer database (model → read key, counter addresses). |
| `tools/windows/` | Driver switch scripts for Windows (see its README). |

## What happens on the wire

EJL `@EJL 1284.4` → D4 Init → GetSocketID("EPSON-CTRL") → OpenChannel → credit-gated exchanges:
`st 01 00 01` (status report `@BDC ST2`), then one `|| 07 00 <rkey> 41 BE A0 <addr LE>` per address
(reply `@BDC PS ... EE:AAAAVV;`) → CloseChannel → Exit. Byte-for-byte the same as upstream's L3210 USB
capture (`models/L3210.c`). Turn on *USB trace* in the log to see every packet.

## Ported from upstream main after 1.6.1

- **Maintenance box (#79).** The status byte is the box's *free* space (100 = new box, 0 = full), so the status
  shows "62% free" and "Full" instead of a bare percentage. A power cleaning stops on a full or missing box with
  its own question, also when another printer error was already waved through, and logs the free space before
  the confirmation.
- **Database (#78).** Head ID rows now name one address each. Only `head_id` changed, which is read by
  upstream's full restore; restore isn't ported, so nothing the page reads or writes changes.

## Ported from upstream 1.6.1

- **SX110 family over JIG mode (#48).** SX110, SX115, SX117, SX119, TX110–TX119 and NX110/NX115 have no read or
  write key. They sit in the database's `keyless_models` (`"access": "jig"`), which the build now includes, and
  are read and reset in Epson's keyless JIG mode. The status report still comes over a normal D4 session; the bytes
  then go EJL enter → D4 Init → leave packet mode → `ESC ( R 08 00 00 JIGMODE`, one `JGPG` read per address
  (reply `JGPG 01 00 <byte>`), `JG ESC 00 00 00` to leave. The printer answers no `JGPS` write, so:
  nothing is written until a JIG read answers (a printer outside JIG mode would take writes as print data), and
  each byte is read back as it's written, up to three times, or the reset stops there and names the byte. The
  rest is the same as any reset: status gate, confirmation, read-back. Printer info and firmware are keyed
  reads, so they're not shown for these models. Not yet tried on hardware here.
- `--find-key --all-keys` now sweeps 1-byte addresses too; key search isn't ported, so nothing to change.

## Ported from upstream 1.6.0

- **Write keys (#63).** A `:42:NA;` reply gets one retry with the alternate keyword (`wkey1`), the same as
  `:42:NG;`. An R220 answers NA to a key that isn't its own. Some printers (ET-3950, XP-950) answer `:42:OK;`
  to any key and keep their old values. When every mismatched byte still holds its preflight value, the
  writes go once more with `wkey1`, then the read-back runs again.
- **The read-back has the last word.** A byte that reads back wrong now makes the reset fail (`ok: false`),
  even though every write was acknowledged.
- **No blind starts.** An entry with no reset addresses, or with an out-of-range address, reset value or
  commit mask, or a commit step without an address, is refused before any USB traffic. A preflight that
  gets no answer ends as `not_started`.
- **D4 recovery (#39, #68).** A lost session is rebuilt with a 2 s, 4 s, 8 s spaced backoff. An interface
  that answered the EJL enter (`0xC5`) but then stalled its handshake gets the same spaced retries.
- **Database v1.6.0** (unchanged in v1.6.1), plus status states `NOZZLE CHECK` / `CHARGING` and the cleaning-time field.
- **Printer info (read-only):** firmware version (`vi`), serial from EEPROM when the status report has
  none, page/pass/scan/cleaning counters, and the fatal error log, from the database's new `report`,
  `serial` and `fatal` fields. Read sends `vi` last, so a printer that ignores it can't shift any EEPROM reply.
  **Differs from upstream:** these counters, the first-use date and the fatal error codes are read with the
  first listed address as the *most* significant byte. Upstream 1.6.0 reads them least significant first,
  which gave a real L5598 245,366,784 pages (`0x0EA00000`) instead of 40,974 (`0xA00E`). The database
  lists nearly all of them from high address to low (`[755, 754, 753, 752]`), the same as little-endian
  memory read top-down. Pad counter bytes are a separate field and are unchanged.

Not ported: restore, range reads (`0x51`), key search, `--find-addresses`, network/SNMP.

## Maintenance (upstream 1.6.0)

None of this writes the EEPROM, but a cleaning uses ink, and that ink goes into the waste pads. The order is the
same as a reset: read the state (and the pad counters), gate, one confirmation, send **once**, then watch.

**How each action reaches the printer:**

| Route | When | On the wire |
| --- | --- | --- |
| `factory` | Head cleaning at a level the database lists for this model and nozzle group (L3210: gentle `01`, normal `02`, medium `03`, strong `04`) | One D4 session, `\|\| 06 00 <rkey> 84 7B 42 <level>`, answered `\|\|:84:OK;` |
| `remote` | Nozzle check; power cleaning when the database has no usable charge byte (L3210 lists `FF`, "unknown"); black-only or color-only cleaning; or **Send as print data** ticked | Raw print data on the same bulk endpoint, no D4: EJL exit, `ESC @`, `ESC ( R … REMOTE1`, `NC` / `CH`, leave remote, form feed after a nozzle check, `JE` |
| `factory_print` | Fallback only: the printer answered `:84:NA;` to a non-normal level | The same `0x84` body inside `ESC \| 00 <len>` print data |

An `:84:NA;` answer means nothing ran, so the cleaning is sent once more as print data: the printer's own `CH` for
normal and power cleanings, `factory_print` for other levels. Any other non-OK answer stops without a retry.

**Gates:** the printer must be IDLE with no error. A waste-pad error (SERVICE REQUEST / CARTRIDGE OVERFLOW) means
reset first. With INK OUT, a cleaning would draw air into the head. A nozzle check needs paper. Any gate can be
overridden from the dialog. Strong and power cleanings get a warning and a checkbox: one strong cleaning moved an
L3060's pad counter as much as nine normal ones.

**Watching:** the page polls the status every 2 s. The printer must leave IDLE within 45 s; it then gets 600 s
for a cleaning (180 s for a nozzle check), stretched when it reports how long the cleaning takes. While it works
through print data, a printer may stop answering in D4. Silence then counts as busy, and a status the printer
sends by itself outside packet mode is accepted. **Stop watching** only stops the page; the printer carries on.
Afterwards the pad counters are read again and the change is shown.

## Status

**Tested on real printers: Epson L120 and L3210, on Windows (Chrome, driver switched with
`tools/windows`) and Android (Chrome over USB OTG).** Every function works on both: reading, the pad reset,
nozzle check, head cleaning and power cleaning, and the Windows enable/restore scripts.

Also tested against a simulated printer. Reset: success, commit step, alternate key, `:42:NA;`, blockers,
cancel, model mismatch, and the 1.6.0 cases (NA/NG to the wrong key, acknowledged-and-dropped writes, both keys
dropped, alternate refused, malformed entries, two ignored Inits). Its write packets match upstream's L3210
capture byte for byte. Maintenance: 20 scenarios covering every route, the NA fallbacks, NG, gates, decline,
silent and plain-status printers, WAITING before CLEANING, never started, an error midway, timeout, stop
watching, no database entry.

Other models in the database use the same code paths but haven't been tried on hardware. If something fails,
press *Copy log* (with *USB trace* on) and open an issue.
