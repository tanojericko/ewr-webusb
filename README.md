# EWR WebUSB

Read and reset the waste ink pad counters of an Epson printer in your browser, over USB.
It is free. You install nothing, and you need no license key.
It works in Chrome, Edge and Opera, and in any other browser with WebUSB.

- **Reading is safe.** A read of the counters, ink levels and status writes nothing.
- **A reset asks first.** It shows every byte that it will write and writes only after you accept.
  Before the first write, it downloads a backup of the old values. After the writes, it reads back each byte.
- **Maintenance:** nozzle check, head cleaning and power cleaning.
- **Tested on** Epson L120 and L3210, on Windows and Android. Every function works on both.

> A reset sets the counter to zero, but it does not empty the pads. When a printer really gets to 100%, the pads
> are full of ink. Replace them, or install an external waste-ink tank.

## How to use

1. Open the page and press **Choose Epson printer…**. Select your printer.
2. Check the model. The page selects it automatically when the printer's name is in the database.
   Press **Read printer**.
3. Optional: press **Reset waste pads…** or **Maintenance**. Both become available after a successful read.
4. After a reset, use the printer's **power button** to switch it off. Do not pull the plug.
   Switch the printer on again, then read it again to check the counters.

## How it works

![How EWR WebUSB talks to an Epson printer. The app.js, ewr-reset.js and ewr-maintenance.js files of the page all go through ewr-core.js. It opens an IEEE 1284.4 (D4) session to the printer over WebUSB and reads or writes the EEPROM of the printer.](docs/architecture.png)

All the USB work occurs in your browser. The page sends no data about your printer to any server.
For more details, read the [Technical notes](docs/TECHNICAL.md).

## Setup per platform

### Windows

Windows connects the printer to its own print driver. Thus the browser cannot open the printer at first.
Use the tools in [`tools/windows`](tools/windows) one time to change the driver:

1. Download **[ewr-windows-tools.zip](https://github.com/tanojericko/ewr-webusb/releases/latest/download/ewr-windows-tools.zip)**
   and extract it. Do not run the tools from inside the zip.
2. Connect the printer and switch it on. Double-click **`enable-ewr.cmd`** and allow the admin prompt.
3. Disconnect the printer and connect it again. Then reload the page.

While the tools keep the driver changed, **Windows cannot print to that printer**. Scanning still works.
When you finish, run **`restore-printing.cmd`** to put the print driver back.
Both tools need 64-bit Windows 10 (version 2004) or Windows 11.

### Android

You need a phone with USB OTG and an OTG adapter or cable.
The adapter or cable goes from USB-C or micro-USB to the USB-B port of the printer.
Some phones keep OTG turned off. If the page does not find the printer, turn on **OTG** in Settings.
To find the switch, search Settings for "OTG".

### Linux

The `usblp` driver holds the printer. Connect the printer, run `sudo rmmod usblp` and reload the page.
To undo this, reboot or run `sudo modprobe usblp`. If Chrome then shows *Access denied*, add a udev rule.
The rule must give your user access to vendor ID `04b8`.

### macOS

Pause the print queue and quit Epson Status Monitor.

### ChromeOS

No setup is necessary.

## More

- [Technical notes](docs/TECHNICAL.md): files, the USB protocol, changes from upstream, maintenance details and test status.
- Did something go wrong? Press *Copy log* on the page and open an issue.
  To record every packet, turn on *USB trace* before you try again.

## Credits and license

- **[RxNaison/Epson-Waste-Reset](https://github.com/RxNaison/Epson-Waste-Reset)** by RxNaison is the original
  project. The protocol, the reset and maintenance logic, and the printer database all come from it.
  This repo is an independent JavaScript/WebUSB port, not a fork. Upstream does not endorse it, and the two
  projects have no affiliation.
- **[libwdi](https://github.com/pbatard/libwdi)** by Pete Batard supplies `tools/windows/wdi-simple.exe`
  (LGPL-3.0). Its source is in `tools/libwdi-1.5.1`.

The license is Apache-2.0, the same as upstream. Read [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

## Disclaimer

This tool communicates with your printer directly over USB. A reset changes values in the internal memory of the
printer. This page cannot undo a reset, and a cleaning uses ink. If your printer operates incorrectly after this,
you are responsible for the repair. EWR WebUSB comes with no warranty or guarantee. If you use it, you accept
all the risk. Epson did not make this tool, and Epson does not support or endorse it.
