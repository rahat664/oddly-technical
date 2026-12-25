[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$RunAs,
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$DatabasePath,
    [ValidateSet('AtLogOn', 'AtStartup')]
    [string]$Trigger = 'AtLogOn',
    [string]$TaskName = 'OddlyTechnicalHarnessPublishingScheduler-DryRun'
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$database = [System.IO.Path]::GetFullPath($DatabasePath)
if (-not (Test-Path -LiteralPath $database -PathType Leaf)) { throw 'Database path must identify an existing database; no default database is substituted.' }
if (-not (Test-Path -LiteralPath (Join-Path $repositoryRoot 'package.json'))) { throw 'Harness repository root is invalid.' }
$runner = Join-Path $repositoryRoot 'scripts/run-publishing-scheduler.ps1'
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$xmlEscape = { param([string]$Value) [System.Security.SecurityElement]::Escape($Value) }
$escapedUser = & $xmlEscape $RunAs
$escapedRunner = & $xmlEscape $runner
$escapedDatabase = & $xmlEscape $database
$escapedPowerShell = & $xmlEscape $powerShell
$escapedRoot = & $xmlEscape $repositoryRoot
$triggerXml = if ($Trigger -eq 'AtLogOn') {
    "<LogonTrigger><Enabled>true</Enabled><UserId>$escapedUser</UserId></LogonTrigger>"
} else {
    '<BootTrigger><Enabled>true</Enabled><Delay>PT30S</Delay></BootTrigger>'
}
$logonType = if ($Trigger -eq 'AtLogOn') { 'InteractiveToken' } else { 'S4U' }
$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
 <RegistrationInfo><Description>Oddly Technical local publishing scheduler; DRY_RUN only. Public execution is disabled.</Description></RegistrationInfo>
 <Triggers>$triggerXml</Triggers>
 <Principals><Principal id="Author"><UserId>$escapedUser</UserId><LogonType>$logonType</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
 <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><AllowHardTerminate>false</AllowHardTerminate><StartWhenAvailable>false</StartWhenAvailable><Enabled>false</Enabled><Hidden>false</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT5M</Interval><Count>3</Count></RestartOnFailure><WakeToRun>false</WakeToRun><RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable></Settings>
 <Actions Context="Author"><Exec><Command>$escapedPowerShell</Command><Arguments>-NoProfile -NonInteractive -File &quot;$escapedRunner&quot; -DatabasePath &quot;$escapedDatabase&quot;</Arguments><WorkingDirectory>$escapedRoot</WorkingDirectory></Exec></Actions>
</Task>
"@

Write-Output "Task definition prepared for '$RunAs' using $Trigger. The task definition explicitly has Enabled=false."
if ($Trigger -eq 'AtStartup') { Write-Warning 'AtStartup uses S4U and may require Log on as a batch job plus readable repository/database ACLs for the selected account. Validate those rights without broadening ACLs.' }
Write-Output 'The worker still requires the SQLite scheduler policy to be enabled in DRY_RUN. The launcher refuses any other mode and public execution must remain disabled.'
Register-ScheduledTask -TaskName $TaskName -Xml $xml -User $RunAs -Force -ErrorAction Stop | Out-Null
Disable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null
Write-Output "Registered disabled task '$TaskName'. It was not started or enabled."
