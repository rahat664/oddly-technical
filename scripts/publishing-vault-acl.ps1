# Windows PowerShell 5.1: persist Access only. Set-Acl copies all descriptor
# sections first, including Audit, and can require SeSecurityPrivilege.
function Get-PublishingVaultAccess([string]$Path) {
    $item=Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Publishing vault reparse points are prohibited.' }
    return $item.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
}

function Assert-PublishingVaultDacl([string]$Path) {
    $acl=Get-PublishingVaultAccess $Path
    if (-not $acl.AreAccessRulesProtected) { throw 'Publishing vault DACL inheritance must be disabled.' }
    $accountSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $expected=@($accountSid,'S-1-5-18') | Select-Object -Unique
    $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    if ($rules.Count -ne $expected.Count) { throw 'Publishing vault DACL has unexpected access entries.' }
    $isDirectory=(Get-Item -LiteralPath $Path -Force).PSIsContainer
    foreach($sid in $expected) {
        $rule=@($rules | Where-Object { $_.IdentityReference.Value -eq $sid })
        if ($rule.Count -ne 1 -or $rule[0].AccessControlType -ne 'Allow' -or $rule[0].IsInherited -or
            $rule[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
            $rule[0].PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) { throw 'Publishing vault DACL verification failed.' }
        $inheritance=if($isDirectory){[Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'}else{[Security.AccessControl.InheritanceFlags]::None}
        if ($rule[0].InheritanceFlags -ne $inheritance) { throw 'Publishing vault DACL inheritance flags are invalid.' }
    }
}

function Set-PublishingVaultDacl([string]$Path) {
    $item=Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    # Validate links before changing permissions. Do not read or write Audit,
    # Owner or Group, and do not enable any token privileges.
    $null=Get-PublishingVaultAccess $Path
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if ($item.PSIsContainer) {
        $accessOnly=New-Object Security.AccessControl.DirectorySecurity
        $sddl="D:P(A;OICI;FA;;;$sid)(A;OICI;FA;;;SY)"
    } else {
        $accessOnly=New-Object Security.AccessControl.FileSecurity
        $sddl="D:P(A;;FA;;;$sid)(A;;FA;;;SY)"
    }
    $accessOnly.SetSecurityDescriptorSddlForm($sddl,[Security.AccessControl.AccessControlSections]::Access)
    $item.SetAccessControl($accessOnly)
    Assert-PublishingVaultDacl $Path
}

function Protect-PublishingVaultPath([string]$Path) {
    $full=[IO.Path]::GetFullPath($Path)
    $parent=Split-Path -Parent $full
    if (-not $parent -or $parent -eq [IO.Path]::GetPathRoot($full)) { throw 'An isolated publishing vault directory is required.' }
    # Reject links in the path before creating or securing the isolated leaf.
    $ancestor=$parent
    while($ancestor) {
        if(Test-Path -LiteralPath $ancestor) { $null=Get-PublishingVaultAccess $ancestor }
        $next=Split-Path -Parent $ancestor
        if($next -eq $ancestor){break};$ancestor=$next
    }
    if(Test-Path -LiteralPath $parent) {
        foreach($child in @(Get-ChildItem -LiteralPath $parent -Force)) {
            if($child.PSIsContainer) { throw 'Publishing vault directory contains unrelated entries; ACL unchanged.' }
            if($child.FullName -ne $full -and $child.Name -notmatch '^[a-f0-9-]{36}\.tmp$') { throw 'Publishing vault directory contains unrelated entries; ACL unchanged.' }
            if(($child.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Publishing vault reparse points are prohibited.' }
        }
    } else { [IO.Directory]::CreateDirectory($parent) | Out-Null }
    Set-PublishingVaultDacl $parent
    if(Test-Path -LiteralPath $full) { Set-PublishingVaultDacl $full }
}
