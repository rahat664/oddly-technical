$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$tsx = Join-Path $repoRoot 'node_modules\tsx\dist\cli.mjs'
if (-not (Test-Path -LiteralPath $tsx -PathType Leaf)) { throw 'Repository launch dependencies are missing.' }
$node = (Get-Command node.exe -ErrorAction Stop).Source
$configText = & $node $tsx (Join-Path $repoRoot 'src\cli\harness-desktop-config.ts')
if ($LASTEXITCODE -ne 0) { throw 'Could not read the local Operator API port.' }
$config = $configText | ConvertFrom-Json
$control = Join-Path $PSScriptRoot 'operator-api-control.ps1'
try {
    & $control -Mode Stop -Port ([int]$config.operator.apiPort)
} catch {
    Write-Error 'Graceful shutdown was not confirmed. No process was terminated. A legacy API without the current-user shutdown pipe requires separate operator authorization for one-time replacement.'
    exit 2
}
