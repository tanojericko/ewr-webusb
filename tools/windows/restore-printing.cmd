@echo off
rem Gives the Epson printer interface back to Windows (usbprint) so printing works again.
rem Asks for administrator rights.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0ewr-driver.ps1" -Mode Restore -NoPause
