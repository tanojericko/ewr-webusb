# Windows driver switch

Switches an Epson printer's USB interface to WinUSB so Chrome/Edge can open it, and switches it back afterwards.

| File | What it does |
| --- | --- |
| `enable-ewr.cmd` | Switches the Epson printer interface from `usbprint` to WinUSB, so Chrome/Edge can open it. |
| `restore-printing.cmd` | Removes that WinUSB driver and rescans, so Windows takes the printer back (`usbprint`) and printing works again. |
| `ewr-driver.ps1` | The logic behind both. `-Mode List` shows the connected Epson interfaces and their drivers without needing admin. |

Both `.cmd` files ask for administrator rights (UAC). Windows does not let anything change a device's driver without them.

## Setup

`enable-ewr.cmd` uses **`wdi-simple.exe`** in this folder: the command-line sample from
[libwdi](https://github.com/pbatard/libwdi) 1.5.1 (`examples/wdi-simple`), the library Zadig is built on.
`restore-printing.cmd` needs nothing extra; it uses the built-in `pnputil`.

The included `wdi-simple.exe` is a **WinUSB-only, x64** build (runs on 64-bit Windows 10/11, not on 32-bit or ARM64).
Tested with an Epson L120 and L3210 on Windows: enable and restore both work.

### Rebuilding wdi-simple.exe

Source is in `tools/libwdi-1.5.1`, with two local edits marked `EWR:` (originals kept as `*.orig`):
`msvc/config.h` (libusb0, libusbK and ARM64 turned off) and `libwdi/.msvc/libwdi_static.vcxproj`
(ARM64 installer reference commented out). Needs Visual Studio 2019 Build Tools (or newer) and the
[WDK 8.0 redistributable](https://go.microsoft.com/fwlink/p/?LinkID=253170) for the WinUSB co-installers:

```bat
msiexec /a wdk-redist.msi /qn TARGETDIR=C:\wdkredist
rem copy C:\wdkredist\Windows Kits\8.0\redist\wdf to C:\wdk8\redist\wdf (a path without spaces)
call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
cd tools\libwdi-1.5.1
set NoDefaultCurrentDirectoryInExePath=
msbuild libwdi.sln /t:examples\wdi-simple /p:Configuration=Release /p:Platform=x64 /p:PlatformToolset=v142 "/p:BuildMacros=WDK_DIR=\"C:/wdk8\""
copy x64\Release\examples\wdi-simple.exe ..\windows\
```

With VS 2022, drop `/p:PlatformToolset=v142`.

## How it works

- **Enable** finds Epson (VID `04B8`) interfaces whose driver is `usbprint`, asks which one if there are several,
  then runs `wdi-simple` for that VID/PID/interface with driver type 0 (WinUSB). The driver package is named
  `ewr_winusb.inf` so Restore can recognise it later.
- **Printers that also scan** (for example the L5290) come with Epson's own WinUSB drivers on the scanner and
  "EPSON Utility" interfaces. Enable leaves those alone and switches only the printer interface (`usbprint`).
  It counts the switch as done only when the printer interface shows the driver it installed
  ("EWR WinUSB (Epson …)"), not when any Epson interface is on WinUSB.
- **Restore** finds Epson interfaces on WinUSB. It removes the driver package with
  `pnputil /delete-driver oemNN.inf /uninstall /force`, removes the device node, then runs `pnputil /scan-devices`.
  This has to delete the package: it matches the printer's exact hardware ID, which Windows ranks above
  `usbprint`'s generic printer-class match. If it only removed the device, WinUSB would come straight back.
- Restore removes packages named `ewr_winusb.inf` without asking. For any other WinUSB binding (Zadig, a manual
  Device Manager pick, or a vendor interface Epson itself puts on WinUSB), it asks first. Answer **No** for an
  interface that was already on WinUSB before you started.

`pnputil /remove-device` and `/scan-devices` need Windows 10 version 2004 or later.
