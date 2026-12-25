[CmdletBinding()]
param(
    [string]$TaskName = 'OddlyTechnicalHarnessPublishingScheduler-DryRun',
    [switch]$SkipGracefulWorkerStop
)

$ErrorActionPreference = 'Stop'
if (-not $SkipGracefulWorkerStop) {
    & (Join-Path $PSScriptRoot 'stop-publishing-scheduler.ps1')
}
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) { Write-Output "Task '$TaskName' is not registered."; exit 0 }
if ($task.State -eq 'Running') { throw "Task '$TaskName' still reports Running; task was not removed." }
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
Write-Output "Removed task definition '$TaskName'. No worker process was force-terminated."
