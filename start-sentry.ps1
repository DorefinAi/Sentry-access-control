# Starts Sentry (the monitoring console, 127.0.0.1:3005) under a small watchdog that restarts it if it crashes.
#   powershell -ExecutionPolicy Bypass -File C:\vartmaan\code\sentry\start-sentry.ps1
#   ... -Install    also start it at every Windows sign-in (scheduled task "Sentry autostart")
#   ... -Stop       stop Sentry and its watchdog; nothing else is touched
# Already running: left alone. Build first with "npm run build". Output: sentry\logs\sentry.log, .out.log, .err.log
# (earlier runs in logs\kept, 30 days). Undo -Install: Unregister-ScheduledTask "Sentry autostart"
param([switch]$Install, [switch]$Stop, [switch]$Run)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Logs = Join-Path $Root "logs"
$Kept = Join-Path $Logs "kept"
$Pid1 = Join-Path $Logs "watchdog.pid"
$Child = Join-Path $Logs "sentry.pid"
$Port = 3005
New-Item -ItemType Directory -Force $Kept | Out-Null

function Write-Log([string]$text) { Add-Content -Path (Join-Path $Logs "sentry.log") -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $text" -Encoding utf8 }
# The process in a pid file, only if it is really ours (Windows reuses process numbers)
function Get-Ours([string]$file, [string]$match) {
  if (-not (Test-Path $file)) { return $null }
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$([int](Get-Content $file))" -ErrorAction SilentlyContinue
  if ($p -and $p.CommandLine -match $match) { return $p }
}
$WatchMatch = "start-sentry\.ps1.*-Run"
$ChildMatch = "next.*start.*-p $Port"

if ($Run) {
  $fails = 0
  while ($true) {
    foreach ($n in "sentry.out", "sentry.err") {
      $f = Join-Path $Logs "$n.log"
      if ((Test-Path $f) -and (Get-Item $f).Length -gt 0) { Move-Item -Force $f (Join-Path $Kept "$n.$(Get-Date -Format 'yyyyMMdd-HHmmss-fff').log") -ErrorAction SilentlyContinue }
    }
    Get-ChildItem $Kept -Filter "sentry.*.log" | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Force -ErrorAction SilentlyContinue
    Write-Log "starting"
    $began = Get-Date
    $p = Start-Process -FilePath (Get-Command node).Source -ArgumentList "--no-warnings", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "$Port" -WorkingDirectory $Root `
      -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $Logs "sentry.out.log") -RedirectStandardError (Join-Path $Logs "sentry.err.log")
    Set-Content $Child $p.Id
    $p.WaitForExit()
    Write-Log "exited with code $($p.ExitCode)"
    if (((Get-Date) - $began).TotalSeconds -lt 30) { $fails++ } else { $fails = 0 }
    Start-Sleep -Seconds ([Math]::Min(60, 3 * [Math]::Pow(2, [Math]::Min($fails, 5))))
  }
}

if ($Stop) {
  foreach ($x in @($Pid1, $WatchMatch), @($Child, $ChildMatch)) {
    $p = Get-Ours $x[0] $x[1]
    if ($p) { Stop-Process -Id $p.ProcessId -Force; Write-Host "Stopped $($p.ProcessId)" }
  }
  Write-Log "stopped by hand"
  exit 0
}

if ($Install) {
  $me = "$env:USERDOMAIN\$env:USERNAME"
  $at = New-ScheduledTaskTrigger -AtLogOn -User $me
  $at.Delay = "PT60S"  # after Postgres and the network are up
  Register-ScheduledTask -TaskName "Sentry autostart" -Force -Trigger $at -User $me `
    -Action (New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Root\start-sentry.ps1`"") `
    -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries) | Out-Null
  Write-Host "Sentry will start at every sign-in."
}

if (Get-Ours $Pid1 $WatchMatch) { Write-Host "Sentry's watchdog is already running."; exit 0 }
# Only addresses Sentry itself would use: "tailscale serve" listens on the same port number on the tailnet address
if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -in "127.0.0.1", "0.0.0.0", "::", "::1" }) { Write-Host "Port $Port is already in use; not starting a second Sentry."; exit 1 }
if (-not (Test-Path (Join-Path $Root ".next\BUILD_ID"))) { Write-Host "Not built yet: run npm run build first."; exit 1 }
$w = Start-Process powershell.exe -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$Root\start-sentry.ps1`"", "-Run" -WindowStyle Hidden -PassThru
Set-Content $Pid1 $w.Id
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 1
  try { if ((Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/login" -TimeoutSec 5).StatusCode -eq 200) { Write-Host "Sentry is up: http://localhost:$Port"; exit 0 } } catch { }
}
Write-Host "Sentry did not answer in time; see $Logs\sentry.err.log"
exit 1
