$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$startScript = (Resolve-Path (Join-Path $PSScriptRoot 'start-harness.ps1')).Path
$node = (Get-Command node.exe -ErrorAction Stop).Source
$tsx = Join-Path $repoRoot 'node_modules\.bin\tsx.cmd'
if (-not (Test-Path -LiteralPath $tsx -PathType Leaf)) { throw 'Repository TypeScript runner is missing; no shortcut was installed.' }
$desktop = [Environment]::GetFolderPath([Environment+SpecialFolder]::Desktop)
if (-not $desktop -or -not (Test-Path -LiteralPath $desktop -PathType Container)) { throw 'Current-user Desktop folder is unavailable; no shortcut was installed.' }
if (-not $startScript.StartsWith($repoRoot,[StringComparison]::OrdinalIgnoreCase)) { throw 'Shortcut target is outside the repository.' }

$selfTest = & $node (Join-Path $PSScriptRoot 'harness-desktop-launcher.mjs') --self-test 2>&1
if ($LASTEXITCODE -ne 0 -or ($selfTest -join "`n") -notmatch 'desktop_launcher_self_test=PASS') { throw 'Launcher validation failed; no shortcut was installed.' }
$configOutput = & $tsx 'src/cli/harness-desktop-config.ts' 2>$null
if ($LASTEXITCODE -ne 0) { throw 'Repository runtime configuration validation failed; no shortcut was installed.' }
$config = ($configOutput -join "`n") | ConvertFrom-Json
if ($config.scheduler.started -ne $false -or $config.scheduler.publicExecution -ne $false) { throw 'Launcher safety defaults are not disabled; no shortcut was installed.' }

$linkPath = Join-Path $desktop 'Oddly Technical Harness.lnk'
$shell = New-Object -ComObject WScript.Shell
if (Test-Path -LiteralPath $linkPath) {
    $existing = $shell.CreateShortcut($linkPath)
    $same = $existing.TargetPath -ieq (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -and $existing.Arguments.Contains($startScript)
    if ($same) { Write-Output "Shortcut already targets the validated launcher: $linkPath"; exit 0 }
    throw 'An unrelated Desktop shortcut already uses this filename; it was preserved.'
}
$shortcut = $shell.CreateShortcut($linkPath)
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shortcut.Arguments = "-NoProfile -File `"$startScript`""
$shortcut.WorkingDirectory = $repoRoot
$shortcut.Description = 'Start or open the local Oddly Technical Harness Operator Console'
$shortcut.IconLocation = "$($shortcut.TargetPath),0"
$shortcut.Save()
Write-Output "Installed current-user shortcut: $linkPath"
Write-Output 'Target: current-user Windows PowerShell; arguments contain only the validated repository launcher path.'
