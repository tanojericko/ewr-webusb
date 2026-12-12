<#
  ewr-driver.ps1 - hand an Epson printer's USB printer interface to WinUSB so
  Chrome/Edge can open it over WebUSB, and give it back to Windows afterwards.

    -Mode List      show connected Epson USB interfaces and their drivers (no admin)
    -Mode Enable    usbprint -> WinUSB, using wdi-simple.exe (libwdi, the library behind Zadig)
    -Mode Restore   WinUSB -> usbprint: delete the WinUSB driver package, rescan

  Enable and Restore relaunch themselves elevated (UAC prompt).
  Usually started from enable-ewr.cmd / restore-printing.cmd next to this file.
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('List', 'Enable', 'Restore')][string]$Mode,
  [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
$EpsonVid = '04B8'
# The INF name Enable gives the driver package. Restore uses it to recognise
# packages this script installed, so they can be removed without asking.
$EwrInfName = 'ewr_winusb.inf'
$IdPattern = '^USB\\VID_04B8&PID_([0-9A-F]{4})(&MI_([0-9A-F]{2}))?\\'

function Exit-Script([int]$Code) {
  if (-not $NoPause) { Write-Host ''; Read-Host 'Press Enter to close' | Out-Null }
  exit $Code
}

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Every present Epson USB node: the composite parent (usbccgp) and each interface.
function Get-EpsonUsbDevices {
  Get-CimInstance Win32_PnPEntity | Where-Object { $_.DeviceID -match $IdPattern } | ForEach-Object {
    $m = [regex]::Match($_.DeviceID, $IdPattern, 'IgnoreCase')
    $iface = $null
    if ($m.Groups[3].Success) { $iface = [Convert]::ToInt32($m.Groups[3].Value, 16) }
    [pscustomobject]@{
      InstanceId = $_.DeviceID
      Name       = $_.Name
      ProductId  = $m.Groups[1].Value.ToUpper()
      Interface  = $iface
      Service    = [string]$_.Service
    }
  }
}

function Show-Devices($Devices) {
  if (-not $Devices) { Write-Host 'No Epson USB device is connected.'; return }
  $Devices | Sort-Object InstanceId | Format-Table -AutoSize `
    @{ n = 'PID'; e = { $_.ProductId } },
    @{ n = 'Interface'; e = { if ($_.Interface -eq $null) { '(whole device)' } else { $_.Interface } } },
    @{ n = 'Driver'; e = { $_.Service } },
    Name | Out-Host
}

function Get-DeviceProperty([string]$InstanceId, [string]$Key) {
  try { return (Get-PnpDeviceProperty -InstanceId $InstanceId -KeyName $Key).Data } catch { return $null }
}

# ------------------------------------------------------------------- List

if ($Mode -eq 'List') {
  Show-Devices (Get-EpsonUsbDevices)
  Exit-Script 0
}

# -------------------------------------------------------------- elevation

if (-not (Test-Admin)) {
  Write-Host 'Asking Windows for administrator rights (needed to change drivers)...'
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Mode', $Mode)
  try {
    $p = Start-Process powershell.exe -Verb RunAs -ArgumentList $argList -Wait -PassThru
    exit $p.ExitCode
  } catch {
    Write-Host 'Cancelled: administrator rights were not granted. Nothing was changed.' -ForegroundColor Yellow
    # Pause even with -NoPause: no elevated window opened, so this one is all the user sees.
    Read-Host 'Press Enter to close' | Out-Null
    exit 1
  }
}

# ----------------------------------------------------------------- Enable

if ($Mode -eq 'Enable') {
  $wdi = Join-Path $PSScriptRoot 'wdi-simple.exe'
  if (-not (Test-Path $wdi)) {
    Write-Host "wdi-simple.exe was not found next to this script:" -ForegroundColor Red
    Write-Host "  $wdi"
    Write-Host 'Build it from libwdi (https://github.com/pbatard/libwdi, examples/wdi-simple) and copy it here,'
    Write-Host 'or use Zadig by hand as described in the main README.'
    Exit-Script 1
  }

  $devices = @(Get-EpsonUsbDevices)
  Show-Devices $devices

  # Printers that also scan (L5290 and similar) come with Epson's own WinUSB drivers on their
  # scanner and "EPSON Utility" interfaces. Those stay as they are: only the printer
  # interface (usbprint) is switched, and only a driver this script installed counts as done.
  $candidates = @($devices | Where-Object { $_.Service -eq 'usbprint' })
  $ours = @($devices | Where-Object { $_.Service -eq 'WinUSB' -and $_.Name -like 'EWR WinUSB*' })
  $others = @($devices | Where-Object { $_.Service -eq 'WinUSB' -and $_.Name -notlike 'EWR WinUSB*' })

  if ($candidates.Count -eq 0) {
    if ($ours.Count -gt 0) {
      Write-Host 'The printer interface already uses WinUSB from this tool (shown above). Try the web page first.' -ForegroundColor Yellow
      Write-Host 'If it still cannot open the printer, run restore-printing.cmd and then this again.'
      Exit-Script 0
    }
    Write-Host "No Epson interface using Windows' USB printer driver (usbprint) was found." -ForegroundColor Red
    if ($others.Count -gt 0) {
      Write-Host 'The WinUSB interfaces shown above were not set up by this tool. They are probably the scanner'
      Write-Host "and utility drivers from Epson's own software, and this tool leaves them alone."
    }
    Write-Host 'Is the printer plugged in by USB and switched on?'
    Exit-Script 1
  }

  if ($others.Count -gt 0) {
    Write-Host "Other Epson interfaces already use WinUSB (Epson's scanner or utility drivers). They stay as they are."
  }

  $target = $candidates[0]
  if ($candidates.Count -gt 1) {
    for ($i = 0; $i -lt $candidates.Count; $i++) {
      Write-Host ("  [{0}] PID {1}, interface {2}  {3}" -f ($i + 1), $candidates[$i].ProductId, $candidates[$i].Interface, $candidates[$i].InstanceId)
    }
    $pick = Read-Host 'Which one? (number)'
    $n = 0
    if (-not [int]::TryParse($pick, [ref]$n) -or $n -lt 1 -or $n -gt $candidates.Count) {
      Write-Host 'No valid choice. Nothing was changed.'
      Exit-Script 1
    }
    $target = $candidates[$n - 1]
  }

  $ifaceText = '(whole device)'
  if ($target.Interface -ne $null) { $ifaceText = "interface $($target.Interface)" }
  Write-Host ''
  Write-Host "Switching Epson PID $($target.ProductId), $ifaceText from usbprint to WinUSB."
  Write-Host 'While switched, Windows cannot print to this printer. Run restore-printing.cmd to undo.' -ForegroundColor Yellow
  $ok = Read-Host 'Continue? (y/N)'
  if ($ok -notmatch '^[yY]') { Write-Host 'Nothing was changed.'; Exit-Script 0 }

  $wdiArgs = @(
    '--vid', "0x$EpsonVid", '--pid', "0x$($target.ProductId)",
    '--type', '0',
    '--name', "EWR WinUSB (Epson $($target.ProductId))",
    '--inf', $EwrInfName,
    '--dest', (Join-Path $env:TEMP 'ewr-winusb')
  )
  if ($target.Interface -ne $null) { $wdiArgs += @('--iid', "$($target.Interface)") }

  Write-Host "Running: wdi-simple $($wdiArgs -join ' ')"
  & $wdi @wdiArgs
  $code = $LASTEXITCODE

  Start-Sleep -Seconds 2
  $now = @(Get-EpsonUsbDevices | Where-Object { $_.InstanceId -eq $target.InstanceId })
  if ($code -eq 0 -and $now.Count -gt 0 -and $now[0].Service -eq 'WinUSB') {
    Write-Host 'Done: the printer interface now uses WinUSB. Unplug and replug the printer, then reload the page.' -ForegroundColor Green
    Exit-Script 0
  }
  Write-Host "wdi-simple exited with code $code and the interface does not report WinUSB yet." -ForegroundColor Red
  Write-Host 'Unplug and replug the printer and run "ewr-driver.ps1 -Mode List" to check.'
  Exit-Script 1
}

# ---------------------------------------------------------------- Restore

if ($Mode -eq 'Restore') {
  $targets = @(Get-EpsonUsbDevices | Where-Object { $_.Service -eq 'WinUSB' })
  if ($targets.Count -eq 0) {
    Write-Host 'No Epson interface is using WinUSB. Nothing to restore.' -ForegroundColor Green
    Show-Devices (Get-EpsonUsbDevices)
    Exit-Script 0
  }

  # oemNN.inf -> original INF file name, to tell our packages from anyone else's.
  $originalNames = @{}
  try {
    Get-WindowsDriver -Online | ForEach-Object {
      $originalNames[$_.Driver.ToLower()] = [IO.Path]::GetFileName($_.OriginalFileName).ToLower()
    }
  } catch {
    Write-Host "Could not list driver packages ($($_.Exception.Message)); will ask before each removal." -ForegroundColor Yellow
  }

  $deleted = @{}
  foreach ($t in $targets) {
    $inf = [string](Get-DeviceProperty $t.InstanceId 'DEVPKEY_Device_DriverInfPath')
    $provider = [string](Get-DeviceProperty $t.InstanceId 'DEVPKEY_Device_DriverProvider')
    $original = $originalNames[$inf.ToLower()]
    Write-Host ''
    Write-Host "PID $($t.ProductId), interface $($t.Interface): WinUSB via $inf (original: $original, provider: $provider)"

    # Some Epson models ship a vendor interface that is meant to be on WinUSB.
    # Only remove what this script installed without asking; confirm anything else.
    if ($original -ne $EwrInfName) {
      Write-Host '  This WinUSB driver was not installed by enable-ewr.cmd (Zadig, Device Manager, or Epson itself).' -ForegroundColor Yellow
      Write-Host '  On printers that also scan, Epson installs WinUSB for the scanner and "EPSON Utility" interfaces.'
      Write-Host '  Removing one of those can stop scanning or the Epson utility. Answer N unless you set it up yourself.'
      $ok = Read-Host '  Remove it and give the interface back to Windows? (y/N)'
      if ($ok -notmatch '^[yY]') { Write-Host '  Skipped.'; continue }
    }

    if ($inf -match '^oem\d+\.inf$' -and -not $deleted.ContainsKey($inf)) {
      Write-Host "  pnputil /delete-driver $inf /uninstall /force"
      & pnputil.exe /delete-driver $inf /uninstall /force | Out-Host
      $deleted[$inf] = $true
    }
    # Drops the device node so Windows picks a driver afresh on the rescan.
    # Fails harmlessly if /uninstall already removed it.
    & pnputil.exe /remove-device "$($t.InstanceId)" | Out-Host
  }

  Write-Host ''
  Write-Host 'Rescanning USB devices...'
  & pnputil.exe /scan-devices | Out-Host
  Start-Sleep -Seconds 3

  $after = @(Get-EpsonUsbDevices)
  Show-Devices $after
  if (@($after | Where-Object { $_.Service -eq 'usbprint' }).Count -gt 0) {
    Write-Host 'Done: Windows printing driver (usbprint) is back.' -ForegroundColor Green
  } else {
    Write-Host 'usbprint is not showing yet. Unplug and replug the printer; Windows should reinstall it.' -ForegroundColor Yellow
  }
  Exit-Script 0
}
