$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'publishing-vault-acl.ps1')
$repo=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$testRoot=Join-Path $repo ('data\temp\publishing-vault-acl-'+[Guid]::NewGuid().ToString())
[IO.Directory]::CreateDirectory($testRoot)|Out-Null
$vault=Join-Path $testRoot 'isolated\vault.json'
$script=Join-Path $PSScriptRoot 'publishing-vault.ps1'
$powershell=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$checks=0
function Assert-True($value,[string]$reason) { if(-not $value){throw $reason} }
function Pass([string]$name) { $script:checks++;Write-Output ('PASS '+$name) }
try {
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    $principal=New-Object Security.Principal.WindowsPrincipal($identity)
    Assert-True (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) 'Run this regression under the normal non-elevated user.'
    Pass 'normal non-elevated Windows token'
    $parentBefore=(Get-Acl -LiteralPath $testRoot).Sddl
    & $script -Action Initialize -VaultPath $vault | Out-Null
    Assert-PublishingVaultDacl (Split-Path $vault); Assert-PublishingVaultDacl $vault
    Assert-True ((Get-Acl -LiteralPath $testRoot).Sddl -eq $parentBefore) 'Unrelated parent ACL changed.'
    Pass 'DACL-only creation and exact user/SYSTEM permissions; unrelated parent unchanged'

    # Reproduce the reported legacy failure against a disposable protected directory.
    $legacy=New-Object Security.AccessControl.DirectorySecurity
    $legacy.SetAccessRuleProtection($true,$false)
    $legacy.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($identity.User,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
    $legacyFailed=$false
    try { Set-Acl -LiteralPath (Split-Path $vault) -AclObject $legacy -ErrorAction Stop }
    catch { if($_.Exception -is [Security.AccessControl.PrivilegeNotHeldException] -or $_.Exception.Message -match 'SeSecurityPrivilege'){ $legacyFailed=$true }else{throw} }
    Assert-True $legacyFailed 'Reported legacy SeSecurityPrivilege failure was not reproduced.'
    Protect-PublishingVaultPath $vault
    Pass 'legacy SeSecurityPrivilege failure reproduced; Access-only API succeeds'

    $beforeHash=(Get-FileHash -LiteralPath $vault).Hash
    $beforeKey=(Get-Content -LiteralPath $vault -Raw|ConvertFrom-Json).PUBLISHING_TOKEN_ENCRYPTION_KEY
    $result=& $powershell -NoProfile -NonInteractive -File $script -Action SelfTest -VaultPath $vault 2>&1
    Assert-True ($LASTEXITCODE -eq 0) 'Fresh-process persisted DPAPI test failed.'
    Assert-True ((Get-FileHash -LiteralPath $vault).Hash -eq $beforeHash) 'Read-only self-test changed vault bytes.'
    Pass 'fresh Windows PowerShell process decrypts persisted key without writes'

    function Read-Host { param([string]$Prompt,[switch]$AsSecureString) ConvertTo-SecureString 'acl-test-placeholder-not-real-credentials' -AsPlainText -Force }
    try { & $script -Action ConfigureYouTube -VaultPath $vault | Out-Null }
    finally { Remove-Item Function:\Read-Host }
    Assert-True ((Get-Content -LiteralPath $vault -Raw|ConvertFrom-Json).PUBLISHING_TOKEN_ENCRYPTION_KEY -ceq $beforeKey) 'Existing DPAPI key changed during save.'
    Assert-PublishingVaultDacl $vault
    Assert-True (@(Get-ChildItem -LiteralPath (Split-Path $vault) -Filter '*.tmp').Count -eq 0) 'Temporary file leaked.'
    Pass 'dummy configuration saves atomically; original protected key and DACL persist'

    $configuredHash=(Get-FileHash -LiteralPath $vault).Hash
    $refused=$false
    try { & $script -Action Initialize -VaultPath $vault | Out-Null }catch{ $refused=$_.Exception.Message -match 'initialization refused' }
    Assert-True $refused 'Reinitialization was not refused.'
    Assert-True ((Get-FileHash -LiteralPath $vault).Hash -eq $configuredHash) 'Reinitialization changed existing key.'
    Pass 'existing key reinitialization fails closed without byte changes'

    # Fault injection is confined to a copied test helper, never production code.
    $fixture=Join-Path $testRoot 'fixture';[IO.Directory]::CreateDirectory($fixture)|Out-Null
    Copy-Item -LiteralPath $script -Destination (Join-Path $fixture 'publishing-vault.ps1')
    $helper=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'publishing-vault-acl.ps1'))
    [IO.File]::WriteAllText((Join-Path $fixture 'publishing-vault-acl.ps1'),$helper+"`nfunction Set-PublishingVaultDacl { throw 'injected_acl_access_denied' }`n")
    # PowerShell 5.1 turns redirected native stderr into ErrorRecords. Capture
    # the expected failing child's diagnostics without aborting this assertion.
    $previousPreference=$ErrorActionPreference
    try {
        $ErrorActionPreference='Continue'
        $result=& $powershell -NoProfile -NonInteractive -File (Join-Path $fixture 'publishing-vault.ps1') -Action ConfigureYouTube -VaultPath $vault 2>&1
        $failedExit=$LASTEXITCODE
    } finally { $ErrorActionPreference=$previousPreference }
    Assert-True ($failedExit -ne 0) 'Injected ACL error did not terminate operation.'
    Assert-True (($result|Out-String) -match 'injected_acl_access_denied') 'ACL failure was hidden.'
    Assert-True (($result|Out-String) -notmatch 'Read-Host|not-real-credentials') 'Prompt or test secret leaked after ACL failure.'
    Assert-True ((Get-FileHash -LiteralPath $vault).Hash -eq $configuredHash) 'Failed ACL preflight changed credentials.'
    Assert-True (@(Get-ChildItem -LiteralPath (Split-Path $vault) -Filter '*.tmp').Count -eq 0) 'ACL preflight created a credential temporary file.'
    Pass 'ACL failure terminates before prompts, temporary files or credential writes'

    # Also fail at the last ACL check, after empty temp creation but before data.
    $tempDenied=Join-Path $testRoot 'temporary-denied\vault.json'
    $workingHelper=$helper.Replace('function Set-PublishingVaultDacl(','function Set-WorkingPublishingVaultDacl(')
    [IO.File]::WriteAllText((Join-Path $fixture 'publishing-vault-acl.ps1'),$workingHelper+"`nfunction Set-PublishingVaultDacl([string]`$Path) { if(`$Path.EndsWith('.tmp')) { throw 'injected_temporary_acl_denied' }; Set-WorkingPublishingVaultDacl `$Path }`n")
    $previousPreference=$ErrorActionPreference
    try {
        $ErrorActionPreference='Continue'
        $result=& $powershell -NoProfile -NonInteractive -File (Join-Path $fixture 'publishing-vault.ps1') -Action Initialize -VaultPath $tempDenied 2>&1
        $failedExit=$LASTEXITCODE
    } finally { $ErrorActionPreference=$previousPreference }
    Assert-True ($failedExit -ne 0 -and ($result|Out-String) -match 'injected_temporary_acl_denied') 'Temporary ACL failure was not enforced.'
    Assert-True (-not (Test-Path -LiteralPath $tempDenied)) 'Credential file written after temporary ACL failure.'
    Assert-True (@(Get-ChildItem -LiteralPath (Split-Path $tempDenied)).Count -eq 0) 'Failed temporary file was not removed.'
    Pass 'temporary-file ACL failure writes no credentials and cleans the empty file'

    $sibling=Join-Path (Split-Path $vault) 'unrelated.txt';[IO.File]::WriteAllText($sibling,'unrelated test data')
    $sddl=(Get-Acl -LiteralPath (Split-Path $vault)).Sddl;$blocked=$false
    try { Protect-PublishingVaultPath $vault }catch{ $blocked=$_.Exception.Message -match 'unrelated entries' }
    Assert-True $blocked 'Nonisolated directory was not rejected.'
    Assert-True ((Get-Acl -LiteralPath (Split-Path $vault)).Sddl -eq $sddl) 'Rejected directory ACL changed.'
    Pass 'unrelated directory contents rejected before permission changes'
    Remove-Item -LiteralPath $sibling

    $result=& $powershell -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'recover-publishing.ps1') -CheckOnly -VaultPath $vault 2>&1
    Assert-True ($LASTEXITCODE -eq 0) 'Recovery wizard preflight failed under normal user.'
    Assert-True (($result|Out-String) -match 'Recovery wizard preflight PASS') 'Wizard check did not complete.'
    Assert-True ((Get-FileHash -LiteralPath $vault).Hash -eq $configuredHash) 'Wizard preflight changed credentials.'
    Pass 'normal-user wizard preflight validates dummy credentials without OAuth or service restart'
    Write-Output ('vault_acl_checks='+$checks)
} finally {
    # Delete only this run's generated fixture, after checking its absolute boundary.
    $safeRoot=[IO.Path]::GetFullPath((Join-Path $repo 'data\temp'))+[IO.Path]::DirectorySeparatorChar
    $resolved=[IO.Path]::GetFullPath($testRoot)
    if(-not $resolved.StartsWith($safeRoot,[StringComparison]::OrdinalIgnoreCase)){throw 'Test cleanup boundary invalid.'}
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
