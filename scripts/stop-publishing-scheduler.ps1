[CmdletBinding()]
param(
    [ValidateRange(1, 300)]
    [int]$TimeoutSeconds = 45
)

$ErrorActionPreference = 'Stop'
$stateRoot = Join-Path $env:LOCALAPPDATA 'OddlyTechnical\Harness\Scheduler'
if (-not (Test-Path -LiteralPath $stateRoot -PathType Container)) {
    Write-Output 'No local scheduler launcher state exists.'
    exit 0
}
$locks = @(Get-ChildItem -LiteralPath $stateRoot -Filter '*.lock.json' -File -ErrorAction SilentlyContinue)
if ($locks.Count -eq 0) { Write-Output 'No scheduler launcher is running.'; exit 0 }
foreach ($lock in $locks) {
    try { $state = Get-Content -LiteralPath $lock.FullName -Raw | ConvertFrom-Json }
    catch { throw "Invalid scheduler lock file; inspect it manually: $($lock.Name)" }
    if (-not $state.launcherPid -or -not $state.stopFile) { throw "Incomplete scheduler lock file; inspect it manually: $($lock.Name)" }
    $launcher = Get-Process -Id ([int]$state.launcherPid) -ErrorAction SilentlyContinue
    if (-not $launcher) { Write-Output "Stale launcher lock remains for PID $($state.launcherPid); do not terminate any process. The next launcher performs lease-checked recovery."; continue }
    $request = [ordered]@{ requestedAt = [DateTime]::UtcNow.ToString('o'); reason = 'operator_stop_request' } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText([string]$state.stopFile, $request, [System.Text.UTF8Encoding]::new($false))
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        Start-Sleep -Milliseconds 250
        $launcher = Get-Process -Id ([int]$state.launcherPid) -ErrorAction SilentlyContinue
    } while ($launcher -and [DateTime]::UtcNow -lt $deadline)
    if ($launcher) { throw "Graceful stop has not completed. Leave the worker running and inspect its log; no forced termination was attempted." }
    Write-Output "Scheduler launcher PID $($state.launcherPid) stopped gracefully."
}
