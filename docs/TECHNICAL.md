# Technical notes

Details behind [EWR WebUSB](../README.md). This is a port of
[RxNaison/Epson-Waste-Reset](https://github.com/RxNaison/Epson-Waste-Reset) **v1.6.2** plus `main` up to `bdc030c`.
Earlier ports: `f9d4811` / v1.5.1, `662401c` / v1.6.0, `3aa1721` / v1.6.1, `main` up to `ba02f8f`, and `fc40252` / v1.6.2.

## Files

| File | What it is |
| --- | --- |
| `js/ewr-core.js` | WebUSB transport, IEEE 1284.4 (D4) session, status and EEPROM-read commands and parsers, counter math. Port of `d4session.cpp`, `generator.cpp`, `status.cpp`. |
| `js/ewr-reset.js` | Reset lifecycle, a port of upstream `session.cpp`. Steps: preflight read, blocker and model gates, confirmation, writes, commit (`close` ops), read-back verification. The printer must confirm each write with `:42:OK;`. The code uses the alternate key after `:42:NG;` or `:42:NA;`, and when the printer acknowledges writes but drops them. |
| `js/ewr-maintenance.js` | Nozzle check, head cleaning and power cleaning. Port of upstream `maintenance.cpp` and `remote_mode.cpp`. Steps: preflight, gate, one confirmation, the command sent once, then the page watches the printer until it is idle again. |
| `index.html`, `js/app.js` | The page: a dashboard with a staircase gauge per pad counter, ink-tank levels, status tiles, and the reset and maintenance panels. Also the browser check and the safety notice. |
| `css/style.css` | All page styles, light and dark theme. |
| `img/` | Browser logos for the compatibility dialog, and the 1200×630 link-preview banner. |
| `data/database.json` | Upstream printer database (model → read key, counter addresses). |
| `tools/windows/` | Driver switch scripts for Windows (read its README). |

## What happens on the wire

1. EJL `@EJL 1284.4` → D4 Init → GetSocketID("EPSON-CTRL") → OpenChannel.
2. Credit-gated exchanges: `st 01 00 01` (status report `@BDC ST2`).
3. One `|| 07 00 <rkey> 41 BE A0 <addr LE>` per address (reply `@BDC PS ... EE:AAAAVV;`).
4. CloseChannel → Exit.

These packets are byte for byte the same as upstream's L3210 USB capture (`models/L3210.c`).
To see every packet, turn on *USB trace* in the log.

## Ported from upstream main after 1.6.2

- **Byte order of the info counters (#84).** Upstream reversed every `report`, `first_use` and `fatal` list in
  the database. Now every byte list there reads lowest byte first, the same as the pad counters.
  This page used to read those lists highest byte first, so it now reads them lowest byte first.
  The values on the page do not change. A test compared all 1,451 models: the new file read the new way
  gives the same numbers as the old file read the old way. The resets and pad counters do not change.
- **EP-812A (#75).** This is a new database entry. It resets with the keys of the XP-970 entry and the
  EP-80xA layout.
- **Backup before the first write.** Upstream EWR saves its backup after the confirmation and before the
  first write. The page now does the same. If the tab closes during a reset, the backup of the old values
  is already saved. The results screen offers a second backup with the old and new values.

## Ported from upstream 1.6.2

- **EP-711A (#82).** This is a new database entry. It resets with the bytes and keys of the XP-7100 entry.
  Its two pad trip levels (addresses 52 and 53) show under Printer info. No protocol or reset code changed.
- **Counter labels.** Printer info names the common counters with the labels of upstream's `--info`
  ("Pages printed", "Main pad's trip level"). Other keys show as their own words without `_counter`.

## Ported from upstream main after 1.6.1

- **Maintenance box (#79).** The status byte gives the *free* space of the box (100 = new box, 0 = full).
  Thus the status shows "62% free" and "Full", not a bare percentage.
  A full or missing box stops a power cleaning with its own question. This also occurs when the user already
  accepted a different printer error. The page logs the free space before the confirmation.
- **Database (#78).** Each head ID row now names one address. Only `head_id` changed.
  Only upstream's full restore reads `head_id`, and this port has no restore.
  Thus nothing that the page reads or writes changes.

## Ported from upstream 1.6.1

- **SX110 family over JIG mode (#48).** SX110, SX115, SX117, SX119, TX110–TX119 and NX110/NX115 have no read key
  or write key. They are in the `keyless_models` list of the database (`"access": "jig"`), which the build now
  includes. The page reads and resets them in the keyless JIG mode of Epson.
  - The status report still comes over a normal D4 session.
  - For the bytes, the sequence is: EJL enter → D4 Init → leave packet mode → `ESC ( R 08 00 00 JIGMODE`.
    Then one `JGPG` read per address (reply `JGPG 01 00 <byte>`), and `JG ESC 00 00 00` to leave.
  - The printer gives no answer to a `JGPS` write. Thus the page writes nothing until a JIG read answers.
    A printer that is not in JIG mode would accept writes as print data.
  - The page reads back each byte after it writes it, up to three times. If a byte stays incorrect, the reset
    stops at that byte and names it.
  - The other steps are the same as in all resets: status gate, confirmation, read-back.
  - Printer info and firmware need keyed reads. Thus the page does not show them for these models.
  - Nobody has tried this on hardware here.
- `--find-key --all-keys` now also tries 1-byte addresses. This port has no key search, so nothing changed here.

## Ported from upstream 1.6.0

- **Write keys (#63).** After a `:42:NA;` reply, the page tries again one time with the alternate keyword
  (`wkey1`). It does the same after `:42:NG;`. An R220 answers NA to a key that is not its own.
  Some printers (ET-3950, XP-950) answer `:42:OK;` to any key and keep their old values. If every incorrect byte
  still holds its preflight value, the page sends the writes again with `wkey1`. Then the read-back runs again.
- **The read-back decides the result.** If a byte reads back incorrectly, the reset fails (`ok: false`).
  This is true even when the printer acknowledged every write.
- **No blind starts.** The page refuses some entries before any USB traffic:
  - an entry with no reset addresses
  - an entry with an address, reset value or commit mask out of range
  - an entry with a commit step that has no address

  If the preflight gets no answer, the result is `not_started`.
- **D4 recovery (#39, #68).** If the page loses a session, it starts a new one after 2 s, 4 s, then 8 s.
  An interface can answer the EJL enter (`0xC5`) and then stop in its handshake. It gets the same retries.
- **Database v1.6.0** (no change in v1.6.1), plus the status states `NOZZLE CHECK` / `CHARGING` and the
  cleaning-time field.
- **Printer info (read-only).** It shows:
  - the firmware version (`vi`)
  - the serial number from EEPROM, when the status report does not include it
  - page, pass, scan and cleaning counters
  - the fatal error log

  These come from the new `report`, `serial` and `fatal` fields of the database. The read sends `vi` last.
  Thus a printer that ignores `vi` cannot move any EEPROM reply out of order.

  **Byte order:** the page read these lists highest byte first, because the database listed them from high
  address to low (`[755, 754, 753, 752]`). Upstream 1.6.0 read them lowest byte first, which gave a real L5598
  245,366,784 pages (`0x0EA00000`), not 40,974 (`0xA00E`). Upstream fixed the database in `bdc030c` (#84),
  and the page now reads lowest byte first, the same as upstream (see above).

Not ported: restore, range reads (`0x51`), key search, `--find-addresses`, network/SNMP.

## Maintenance (upstream 1.6.0)

Maintenance does not write the EEPROM. But a cleaning uses ink, and that ink goes into the waste pads.
The sequence is the same as for a reset:

1. Read the state and the pad counters.
2. Apply the gates.
3. Ask for one confirmation.
4. Send the command **one time**.
5. Watch the printer.

**How each action gets to the printer:**

| Route | When | On the wire |
| --- | --- | --- |
| `factory` | Head cleaning at a level that the database lists for this model and nozzle group (L3210: gentle `01`, normal `02`, medium `03`, strong `04`) | One D4 session, `\|\| 06 00 <rkey> 84 7B 42 <level>`, answered `\|\|:84:OK;` |
| `remote` | Nozzle check. Power cleaning when the database has no usable charge byte (L3210 lists `FF`, "unknown"). Black-only or color-only cleaning. Or when the user ticks **Send as print data**. | Raw print data on the same bulk endpoint, no D4: EJL exit, `ESC @`, `ESC ( R … REMOTE1`, `NC` / `CH`, leave remote, form feed after a nozzle check, `JE` |
| `factory_print` | Fallback only: the printer answered `:84:NA;` to a level that is not normal | The same `0x84` body inside `ESC \| 00 <len>` print data |

A `:84:NA;` answer means that nothing ran. Thus the page sends the cleaning one more time as print data.
For normal and power cleanings, it uses the printer's own `CH`. For other levels, it uses `factory_print`.
Any other answer that is not OK stops the action without a retry.

**Gates:**

- The printer must be IDLE with no error.
- A waste-pad error (SERVICE REQUEST / CARTRIDGE OVERFLOW) means that you must reset first.
- With INK OUT, a cleaning would pull air into the head.
- A nozzle check needs paper.

You can override each gate in the dialog. Strong and power cleanings show a warning and a checkbox.
One strong cleaning increased the pad counter of an L3060 as much as nine normal cleanings.

**Watching:**

- The page polls the status every 2 s. The printer must leave IDLE within 45 s.
- Then it gets 600 s for a cleaning, or 180 s for a nozzle check. The time increases when the printer reports
  the duration of the cleaning.
- While a printer works through print data, it may stop answering in D4. The page then counts silence as busy.
  It also accepts a status that the printer sends by itself outside packet mode.
- **Stop watching** only stops the page. The printer continues.
- After the action, the page reads the pad counters again and shows the change.

## Status

**Tested on real printers: Epson L120 and L3210, on Windows and Android.**
On Windows the test used Chrome, with the driver changed by `tools/windows`. On Android it used Chrome over USB OTG.
Every function works on both: reading, the pad reset, nozzle check, head cleaning, power cleaning, and the
Windows enable and restore scripts.

The code also passed tests against a simulated printer:

- **Reset:** success, commit step, alternate key, `:42:NA;`, blockers, cancel, model mismatch.
  Also the 1.6.0 cases: NA/NG to the incorrect key, writes acknowledged and dropped, both keys dropped,
  alternate key refused, malformed entries, two ignored Inits.
  Its write packets are byte for byte the same as upstream's L3210 capture.
- **Maintenance:** 20 scenarios. They cover every route, the NA fallbacks, NG, gates and decline.
  They also cover silent and plain-status printers, WAITING before CLEANING, never started, an error during
  the action, timeout, stop watching, and no database entry.

Other models in the database use the same code paths, but nobody has tried them on hardware.
If something fails, press *Copy log* (with *USB trace* on) and open an issue.
