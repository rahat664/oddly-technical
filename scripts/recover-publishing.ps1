param([switch]$CheckOnly,[string]$VaultPath)
$ErrorActionPreference='Stop'
if($VaultPath -and -not $CheckOnly) { throw 'A custom vault path is supported only for the no-write wizard check.' }
$repoRoot=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location -LiteralPath $repoRoot
& (Join-Path $PSScriptRoot 'publishing-vault.ps1') -Action Secure -VaultPath $VaultPath
if($CheckOnly) {
    & (Join-Path $PSScriptRoot 'publishing-vault.ps1') -Action SelfTest -VaultPath $VaultPath
    Write-Output 'Recovery wizard preflight PASS; no prompts, service restarts, OAuth or publishing performed.'
    return
}
Write-Host 'Publishing credential recovery. Enter existing app settings only in this local window.'
Write-Host 'Original encrypted credentials are preserved. No video will be uploaded or published by this wizard.'
& (Join-Path $PSScriptRoot 'publishing-vault.ps1') -Action ConfigureYouTube -SkipExisting -VaultPath $VaultPath
$meta=Read-Host 'Configure existing Facebook app too? Type yes, otherwise press Enter'
if ($meta -ceq 'yes') { & (Join-Path $PSScriptRoot 'publishing-vault.ps1') -Action ConfigureFacebook -SkipExisting -VaultPath $VaultPath }
& (Join-Path $PSScriptRoot 'publishing-vault.ps1') -Action SelfTest -VaultPath $VaultPath
& (Join-Path $PSScriptRoot 'stop-operator-api.ps1')
if ($LASTEXITCODE -ne 0) { throw 'Graceful API shutdown failed; recovery configuration is saved but not activated.' }
& (Join-Path $PSScriptRoot 'start-harness.ps1') -PublishingRecovery
Write-Host 'Log into Operator. Open a job Publishing panel and select Reconnect with OAuth consent.'
Write-Host 'Select Oddly Technical channel UCgzDYUVyZWW79Hui8lByRvw. Complete Google consent yourself.'
Write-Host 'Then select Verify channel and refresh token. Facebook must pass its own Page verification separately.'
Write-Host 'Future one-click launches must use scripts/start-harness.ps1 -PublishingRecovery.'
