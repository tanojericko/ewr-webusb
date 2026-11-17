@echo off
rem Switches the Epson printer interface from usbprint to WinUSB so the EWR page can open it.
rem Asks for administrator rights. Undo with restore-printing.cmd.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0ewr-driver.ps1" -Mode Enable -NoPause
