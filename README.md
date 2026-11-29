# EWR WebUSB

Read and reset Epson waste ink pad counters right in your browser, over USB. Free, no install, no license key.
Works in Chrome, Edge and Opera (any browser with WebUSB).

- **Reading is safe.** Reading the counters, ink levels and status never writes anything.
- **Resetting asks first.** It shows every byte it will write, writes only after you confirm, checks each one
  afterwards, and downloads a backup of the old values.
- **Maintenance:** nozzle check, head cleaning and power cleaning.
- **Tested on** Epson L120 and L3210, on Windows and Android. Every function works on both.

> Resetting the counter doesn't empty the pads. Once a printer really reaches 100%, the pads are soaked:
> replace them or fit an external waste-ink tank.

## How to use

1. Open the page and press **Choose Epson printer…**, then pick your printer.
2. Check the model (picked automatically when the printer's name is in the database) and press **Read printer**.
3. Optional: **Reset waste pads…** or **Maintenance**. Both unlock after a successful read.
4. After a reset, turn the printer off with its **power button** (not the plug), turn it back on, and read it
   again to check.

## How it works

![How EWR WebUSB talks to an Epson printer: the page's app.js, ewr-reset.js and ewr-maintenance.js all go through ewr-core.js, which opens an IEEE 1284.4 (D4) session to the printer over WebUSB and reads or writes its EEPROM](docs/architecture.png)

All the USB work happens in your browser: nothing about your printer is sent anywhere. Details in
[Technical notes](docs/TECHNICAL.md).

## Setup per platform

### Windows

Windows locks the printer to its own print driver, so the browser can't open it at first. Switch it once with
the tools in [`tools/windows`](tools/windows):

1. Download **[ewr-windows-tools.zip](https://github.com/tanojericko/ewr-webusb/releases/latest/download/ewr-windows-tools.zip)**
   and extract it (don't run it from inside the zip).
2. Plug in and turn on the printer, then double-click **`enable-ewr.cmd`** and allow the admin prompt.
3. Unplug and replug the printer, then reload the page.

While switched, **Windows can't print to that printer** (scanning still works). When you're done, run
**`restore-printing.cmd`** to switch it back. Both need Windows 10 (version 2004) or 11, 64-bit.

### Android

No setup. You need a phone with USB OTG and an OTG adapter or cable (USB-C or micro-USB to the printer's USB-B port).

### Linux

The `usblp` driver holds the printer. With it plugged in, run `sudo rmmod usblp` and reload the page.
To undo, reboot or run `sudo modprobe usblp`. If Chrome then says *Access denied*, add a udev rule giving your
user access to vendor ID `04b8`.

### macOS

Pause the print queue and quit Epson Status Monitor.

### ChromeOS

No setup.

## More

- [Technical notes](docs/TECHNICAL.md): files, the USB protocol, what changed from upstream, maintenance details, test status.
- Something went wrong? Press *Copy log* on the page (turn on *USB trace* for every packet) and open an issue.

## Credits and license

- **[RxNaison/Epson-Waste-Reset](https://github.com/RxNaison/Epson-Waste-Reset)** by RxNaison: the original
  project. The protocol, reset and maintenance logic, and the printer database all come from it.
  This repo is an independent JavaScript/WebUSB port, not a fork, and is not affiliated with or endorsed by upstream.
- **[libwdi](https://github.com/pbatard/libwdi)** by Pete Batard: `tools/windows/wdi-simple.exe` (LGPL-3.0,
  source in `tools/libwdi-1.5.1`).

Licensed under Apache-2.0, like upstream. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

## Disclaimer

This tool talks to your printer directly over USB, and a reset changes values in its internal memory.
This page can't undo a reset, and a cleaning uses up ink. If your printer misbehaves afterwards, fixing it is up to you. EWR WebUSB comes with no warranty or guarantee: if you use
it, you do so at your own risk. It is not made, supported or endorsed by Epson.
