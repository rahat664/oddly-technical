param([switch]$SelfTest,[switch]$PublishingRecovery)
$ErrorActionPreference = 'Stop'
if ($PublishingRecovery) { & (Join-Path $PSScriptRoot 'publishing-vault.ps1') -Action Load }
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$launcher = Join-Path $PSScriptRoot 'harness-desktop-launcher.mjs'
$nodeCommand = Get-Command node.exe -ErrorAction Stop
$nodePath = $nodeCommand.Source

function Show-LauncherMessage([string]$title,[string]$message,[int]$style) {
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show($message,$title,[System.Windows.Forms.MessageBoxButtons]::OK,[System.Windows.Forms.MessageBoxIcon]$style) | Out-Null
    } catch { Write-Output "$title`: $message" }
}

if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw 'Harness launcher file is missing.' }
$resolvedLauncher = (Resolve-Path -LiteralPath $launcher).Path
if (-not $resolvedLauncher.StartsWith($repoRoot,[StringComparison]::OrdinalIgnoreCase)) { throw 'Harness launcher target is outside the repository.' }

$arguments = @($resolvedLauncher)
if ($SelfTest) { $arguments += '--self-test' }
$output = & $nodePath @arguments 2>&1
$exitCode = $LASTEXITCODE
$lines = @($output | ForEach-Object { [string]$_ })
$summary = $null
for ($i=$lines.Count-1; $i -ge 0; $i--) {
    try { $candidate = $lines[$i] | ConvertFrom-Json -ErrorAction Stop; if ($candidate -is [pscustomobject]) { $summary=$candidate; break } } catch { }
}
if ($SelfTest) {
    if ($exitCode -ne 0) { throw 'Harness desktop launcher self-test failed.' }
    Write-Output 'desktop_launcher_self_test=PASS'
    exit 0
}
if ($exitCode -ne 0 -or -not $summary -or $summary.ok -ne $true) {
    $reason = if ($summary.reason) { [string]$summary.reason } else { 'startup_failed_check_sanitized_log' }
    $log = if ($summary.logPath) { [string]$summary.logPath } else { Join-Path $env:LOCALAPPDATA 'OddlyTechnical\Harness\DesktopLauncher\startup.jsonl' }
    Show-LauncherMessage 'Oddly Technical Harness did not start' ("Reason: $reason`r`n`r`nStartup log: $log`r`n`r`nNo unrelated process was stopped or replaced.") 16
    exit 1
}
Start-Process -FilePath ([string]$summary.dashboard)
if ($summary.searchWarning) {
    Show-LauncherMessage 'Harness started with a dependency warning' ("The Operator Console is open, but the configured local research search service did not respond. Start the existing SearXNG service before running research.`r`n`r`nStartup log: $($summary.logPath)") 48
} else {
    Show-LauncherMessage 'Oddly Technical Harness' "The Operator Console is ready. Scheduler was not started; public provider execution remains disabled." 64
}
