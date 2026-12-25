param(
    [Parameter(Mandatory=$true)][ValidateSet('Server','Stop')][string]$Mode,
    [Parameter(Mandatory=$true)][ValidateRange(1,65535)][int]$Port
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Core

$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sha = [System.Security.Cryptography.SHA256]::Create()
$sidHash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($sid)))).Replace('-', '').Substring(0,16).ToLowerInvariant()
$pipeName = "oddly-technical-api-$sidHash-$Port"
$pipeOptions = [System.IO.Pipes.PipeOptions]::Asynchronous -bor [System.IO.Pipes.PipeOptions]::CurrentUserOnly

if ($Mode -eq 'Stop') {
    $pipe = [System.IO.Pipes.NamedPipeClientStream]::new('.', $pipeName, [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::None)
    try {
        $pipe.Connect(5000)
        $writer = [System.IO.StreamWriter]::new($pipe, [Text.Encoding]::UTF8, 1024, $true)
        $reader = [System.IO.StreamReader]::new($pipe, [Text.Encoding]::UTF8, $false, 1024, $true)
        $writer.AutoFlush = $true
        $writer.WriteLine('STOP')
        $readTask = $reader.ReadLineAsync()
        if (-not $readTask.Wait(35000)) { throw 'api_graceful_shutdown_timeout' }
        $result = $readTask.Result
        if ($result -ne 'STOPPED') { throw 'api_graceful_shutdown_not_confirmed' }
        Write-Output 'api_graceful_shutdown=confirmed'
    } finally { if ($pipe) { $pipe.Dispose() } }
    return
}

$server = [System.IO.Pipes.NamedPipeServerStream]::new($pipeName, [System.IO.Pipes.PipeDirection]::InOut, 1, [System.IO.Pipes.PipeTransmissionMode]::Byte, $pipeOptions, 4096, 4096)
$pendingConnection = $server.BeginWaitForConnection($null, $null)
[Console]::Out.WriteLine('READY')
$server.EndWaitForConnection($pendingConnection)
$reader = [System.IO.StreamReader]::new($server, [Text.Encoding]::UTF8, $false, 1024, $true)
$writer = [System.IO.StreamWriter]::new($server, [Text.Encoding]::UTF8, 1024, $true)
$writer.AutoFlush = $true
$command = $reader.ReadLine()
if ($command -ne 'STOP') { throw 'invalid_api_control_command' }
[Console]::Out.WriteLine('STOP_REQUEST')
$ack = [Console]::In.ReadLine()
if ($ack -ne 'STOPPED') { throw 'api_shutdown_not_completed' }
$writer.WriteLine('STOPPED')
$server.Dispose()
