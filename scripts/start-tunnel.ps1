param(
  [Parameter(Mandatory=$true)]
  [string]$RemoteHost,
  [int]$LocalPort = 18085,
  [int]$RemotePort = 8085,
  [string]$LogDir = (Join-Path $env:LOCALAPPDATA "gemini-web-bridge")
)

$ErrorActionPreference = "Continue"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$log = Join-Path $LogDir "tunnel.log"

function Write-Log([string]$Message) {
  try {
    if ((Test-Path $log) -and ((Get-Item $log).Length -gt 1048576)) {
      Remove-Item $log -Force
    }
  } catch {}
  try {
    "$(Get-Date -Format o) $Message" | Out-File -FilePath $log -Append -Encoding utf8
  } catch {}
}

# One tunnel per local port. If something is already listening, leave it alone.
try {
  $existing = Get-NetTCPConnection -State Listen -LocalPort $LocalPort -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Log "Port $LocalPort is already listening; tunnel not started."
    exit 0
  }
} catch {}

Write-Log "Starting SSH tunnel 127.0.0.1:$LocalPort -> ${RemoteHost}:127.0.0.1:$RemotePort"

while ($true) {
  $sshArgs = @(
    "-N",
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "TCPKeepAlive=yes",
    "-L", "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}",
    $RemoteHost
  )
  & ssh @sshArgs 2>> $log
  $code = $LASTEXITCODE
  Write-Log "ssh exited with code $code; retrying in 5 seconds"
  Start-Sleep -Seconds 5
}
