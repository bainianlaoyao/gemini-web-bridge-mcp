param(
  [Parameter(Mandatory=$true)]
  [string]$RemoteHost,
  [int]$LocalPort = 18085,
  [int]$RemotePort = 8085
)

$ErrorActionPreference = "Stop"
$script = Join-Path $PSScriptRoot "start-tunnel.ps1"
if (-not (Test-Path $script)) {
  throw "start-tunnel.ps1 not found next to this installer."
}

$startup = [Environment]::GetFolderPath("Startup")
$vbsPath = Join-Path $startup "GeminiBridgeTunnel.vbs"

$cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""$script"" -RemoteHost $RemoteHost -LocalPort $LocalPort -RemotePort $RemotePort"
$vbsCmd = $cmd.Replace('"', '""')
$vbs = "Set sh = CreateObject(""WScript.Shell"")" + "`r`n" + "sh.Run ""$vbsCmd"", 0, False" + "`r`n"

Set-Content -Path $vbsPath -Value $vbs -Encoding ASCII
Write-Host "Installed startup tunnel: $vbsPath"

$already = $false
try {
  $already = [bool](Get-NetTCPConnection -State Listen -LocalPort $LocalPort -ErrorAction SilentlyContinue)
} catch {}

if (-not $already) {
  Start-Process -FilePath "powershell.exe" -ArgumentList @(
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
    "-File", "`"$script`"", "-RemoteHost", $RemoteHost, "-LocalPort", $LocalPort, "-RemotePort", $RemotePort
  ) -WindowStyle Hidden
  Write-Host "Started the SSH tunnel now (127.0.0.1:$LocalPort -> ${RemoteHost}:127.0.0.1:$RemotePort)."
} else {
  Write-Host "Port $LocalPort is already listening; tunnel already running."
}
