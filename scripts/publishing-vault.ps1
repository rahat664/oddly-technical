param([ValidateSet('Initialize','ConfigureYouTube','ConfigureFacebook','Load','Status','SelfTest','Secure')][string]$Action='Status', [string]$VaultPath, [switch]$SkipExisting)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
if (-not $VaultPath) { $VaultPath=Join-Path $env:LOCALAPPDATA 'OddlyTechnical\Harness\PublishingRecovery\vault.json' }
. (Join-Path $PSScriptRoot 'publishing-vault-acl.ps1')
$VaultPath=[IO.Path]::GetFullPath($VaultPath)
# Preflight before prompting for secrets, decrypting or writing credentials.
Protect-PublishingVaultPath $VaultPath
$allowed=@('PUBLISHING_TOKEN_ENCRYPTION_KEY','GOOGLE_OAUTH_CLIENT_ID','GOOGLE_OAUTH_CLIENT_SECRET','GOOGLE_OAUTH_REDIRECT_URI','META_APP_ID','META_APP_SECRET','META_OAUTH_REDIRECT_URI')
function Protect-Value([string]$value) {
    $bytes=[Text.Encoding]::UTF8.GetBytes($value)
    try { [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)) }
    finally { [Array]::Clear($bytes,0,$bytes.Length) }
}
function Unprotect-Value([string]$value) {
    $bytes=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($value),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    try { [Text.Encoding]::UTF8.GetString($bytes) } finally { [Array]::Clear($bytes,0,$bytes.Length) }
}
function Read-Private([string]$label) {
    $secure=Read-Host $label -AsSecureString
    $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $value=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr); if (-not $value.Trim()) { throw 'Empty configuration rejected.' }; return $value }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}
function Save-Vault($vault) {
    $parent=Split-Path -Parent $VaultPath
    Protect-PublishingVaultPath $VaultPath
    $temp=Join-Path $parent ([Guid]::NewGuid().ToString()+'.tmp')
    try {
        # Secure and verify the empty temporary file before writing any secret.
        $empty=[IO.File]::Open($temp,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None); $empty.Dispose()
        Set-PublishingVaultDacl $temp
        Assert-PublishingVaultDacl $parent
        [IO.File]::WriteAllText($temp,($vault|ConvertTo-Json -Compress))
        if(Test-Path -LiteralPath $VaultPath) { [IO.File]::Replace($temp,$VaultPath,[NullString]::Value) }
        else { [IO.File]::Move($temp,$VaultPath) }
        Assert-PublishingVaultDacl $VaultPath
    }
    finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp } }
}
$vault=@{}
if (Test-Path -LiteralPath $VaultPath) { $data=Get-Content -LiteralPath $VaultPath -Raw|ConvertFrom-Json; foreach($p in $data.PSObject.Properties) { if ($allowed -notcontains $p.Name) { throw 'Unexpected vault field.' }; $vault[$p.Name]=[string]$p.Value } }
switch($Action) {
    'Secure' { Write-Output 'Publishing recovery vault DACL verified; credential contents unchanged.' }
    'Initialize' {
        if ($vault.ContainsKey('PUBLISHING_TOKEN_ENCRYPTION_KEY')) { throw 'Existing recovery key preserved; initialization refused.' }
        $key=New-Object byte[] 32; $rng=[Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($key); $vault.PUBLISHING_TOKEN_ENCRYPTION_KEY=Protect-Value ([Convert]::ToBase64String($key)); Save-Vault $vault }
        finally { [Array]::Clear($key,0,$key.Length); $rng.Dispose() }
        Write-Output 'Recovery key persisted using Windows CurrentUser DPAPI. Existing account records unchanged. Not activated.'
    }
    'ConfigureYouTube' {
        if (-not $vault.ContainsKey('PUBLISHING_TOKEN_ENCRYPTION_KEY')) { throw 'Initialize recovery vault first.' }
        if ($SkipExisting -and $vault.ContainsKey('GOOGLE_OAUTH_CLIENT_ID') -and $vault.ContainsKey('GOOGLE_OAUTH_CLIENT_SECRET')) { Write-Output 'Existing YouTube app configuration preserved; no credential prompt required.'; break }
        $vault.GOOGLE_OAUTH_CLIENT_ID=Protect-Value (Read-Private 'Existing Google OAuth client ID')
        $vault.GOOGLE_OAUTH_CLIENT_SECRET=Protect-Value (Read-Private 'Existing Google OAuth client secret')
        $vault.GOOGLE_OAUTH_REDIRECT_URI=Protect-Value 'http://127.0.0.1:4310/api/publishing/oauth/youtube/callback'
        Save-Vault $vault; Write-Output 'YouTube app configuration saved. OAuth consent and provider verification still required.'
    }
    'ConfigureFacebook' {
        if (-not $vault.ContainsKey('PUBLISHING_TOKEN_ENCRYPTION_KEY')) { throw 'Initialize recovery vault first.' }
        if ($SkipExisting -and $vault.ContainsKey('META_APP_ID') -and $vault.ContainsKey('META_APP_SECRET')) { Write-Output 'Existing Facebook app configuration preserved; no credential prompt required.'; break }
        $vault.META_APP_ID=Protect-Value (Read-Private 'Existing Meta app ID')
        $vault.META_APP_SECRET=Protect-Value (Read-Private 'Existing Meta app secret')
        $vault.META_OAUTH_REDIRECT_URI=Protect-Value 'http://127.0.0.1:4310/api/publishing/oauth/facebook/callback'
        Save-Vault $vault; Write-Output 'Facebook app configuration saved. OAuth consent and provider verification still required.'
    }
    'Load' {
        if (-not $vault.ContainsKey('PUBLISHING_TOKEN_ENCRYPTION_KEY')) { throw 'Recovery vault missing.' }
        # Never silently replace an explicitly configured key or OAuth app.
        $pending=@{}
        foreach($name in $vault.Keys) { $value=Unprotect-Value $vault[$name]; $existing=[Environment]::GetEnvironmentVariable($name,'Process'); if ($existing -and $existing -cne $value) { throw 'Conflicting process configuration; recovery vault not loaded.' }; $pending[$name]=$value }
        foreach($name in $pending.Keys) { [Environment]::SetEnvironmentVariable($name,$pending[$name],'Process') }
    }
    'SelfTest' {
        $sample=[Guid]::NewGuid().ToString(); if ((Unprotect-Value (Protect-Value $sample)) -cne $sample) { throw 'DPAPI roundtrip failed.' }
        foreach($name in $vault.Keys) { $value=Unprotect-Value $vault[$name]; if ($name -eq 'PUBLISHING_TOKEN_ENCRYPTION_KEY' -and [Convert]::FromBase64String($value).Length -ne 32) { throw 'Recovery key format invalid.' } }
        Write-Output 'DPAPI roundtrip and persisted field decryption PASS; no provider verification performed.'
    }
    'Status' { foreach($name in $allowed) { Write-Output ($name+'='+$vault.ContainsKey($name)) } }
}
