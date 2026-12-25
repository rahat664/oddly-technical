[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$DatabasePath
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$database = [System.IO.Path]::GetFullPath($DatabasePath)
if (-not (Test-Path -LiteralPath $database -PathType Leaf)) {
    throw 'Scheduler database does not exist; refusing to fall back to the repository default database.'
}
$node = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $node) { throw 'Node.js executable was not found in this account PATH.' }
$pnpm = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
if (-not $pnpm) { throw 'pnpm.cmd was not found in this account PATH.' }
if (-not (Test-Path -LiteralPath (Join-Path $repositoryRoot 'package.json'))) { throw 'Harness repository root is invalid.' }

# The scheduled task runs in a fresh process. Load the same DPAPI CurrentUser vault
# before starting Node so DODO-PC\rahat can decrypt the publishing key and app config.
$vaultLoader = Join-Path $repositoryRoot 'scripts\publishing-vault.ps1'
if (-not (Test-Path -LiteralPath $vaultLoader -PathType Leaf)) { throw 'Publishing recovery vault loader is missing.' }
& $vaultLoader -Action Load
if ($LASTEXITCODE -ne 0) { throw 'Publishing recovery vault could not be loaded for this worker identity.' }

$env:HARNESS_DATABASE_PATH = $database
$env:SCHEDULER_ENABLED = 'true'
$env:SCHEDULER_MISSED_POLICY = 'hold_for_review'
Set-Location -LiteralPath $repositoryRoot
& $node.Source (Join-Path $repositoryRoot 'scripts/publishing-scheduler-launcher.mjs') --database-path $database --dry-run
exit $LASTEXITCODE
