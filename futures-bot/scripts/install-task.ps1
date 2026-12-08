# Registers (or replaces) the Windows scheduled task that runs the paper-trading check every hour
# at 7 minutes past, for the current user, while logged in. A check that finds no newly closed
# 4-hour candle changes nothing, so hourly is safe in any time zone and catches up after sleep.
#   powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1 -Remove
param([switch]$Remove)
$name = "futures-bot paper"
if ($Remove) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  Write-Output "Removed scheduled task '$name'"
  exit 0
}
$vbs = Join-Path $PSScriptRoot "paper-task.vbs"
$now = Get-Date
$first = $now.Date.AddHours($now.Hour).AddMinutes(7)
if ($first -le $now) { $first = $first.AddHours(1) }
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbs`""
$trigger = New-ScheduledTaskTrigger -Once -At $first -RepetitionInterval (New-TimeSpan -Hours 1)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Output "Scheduled task '$name' registered; first run at $first, then every hour"
