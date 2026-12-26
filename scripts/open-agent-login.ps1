$ErrorActionPreference = 'Stop'
$bridge = Split-Path $PSScriptRoot
$agentDir = Join-Path $env:LOCALAPPDATA 'GeminiLocalMCP/agent'
$pidFile = Join-Path $agentDir browser.pid
if (Test-Path $pidFile) {
    $browserId = [int](Get-Content -LiteralPath $pidFile)
    $browser = Get-CimInstance Win32_Process -Filter "ProcessId=$browserId"
    $profile = Join-Path $agentDir browser-data
    if ($browser -and $browser.Name -eq 'chrome.exe' -and $browser.CommandLine.Contains($profile)) {
        if (!$browser.CommandLine.Contains('--headless')) {
            $title = (Get-Process -Id $browserId).MainWindowTitle
            (New-Object -ComObject WScript.Shell).AppActivate($browserId) | Out-Null
            Write-Output $title
            exit
        }
        $raw = & node (Join-Path $bridge windows-agent.mjs) status
        if ($LASTEXITCODE -ne 0) { throw 'Cannot confirm dedicated browser is idle' }
        $state = $raw | ConvertFrom-Json
        if ($state.busy) { throw 'Dedicated browser has active tasks' }
        Stop-Process -Id $browserId
        Wait-Process -Id $browserId -ErrorAction SilentlyContinue -Timeout 10
    }
}
$chrome = $env:GEMINI_AGENT_CHROME
if (!$chrome) {
    $build = Get-ChildItem "$env:LOCALAPPDATA/ms-playwright" -Directory |
        Where-Object { $_.Name -match '^chromium-\d+$' -and (Test-Path (Join-Path $_.FullName 'chrome-win64/chrome.exe')) } |
        Sort-Object { [int]($_.Name.Substring(9)) } -Descending | Select-Object -First 1
    $chrome = Join-Path $build.FullName 'chrome-win64/chrome.exe'
}
$profile = Join-Path $agentDir browser-data
$extension = Join-Path $agentDir extension
$account = ($env:GEMINI_BRIDGE_ACCOUNT ?? '').Trim()
$loginUrl = if ($account) {
    'https://gemini.google.com/app?authuser=' + [uri]::EscapeDataString($account)
} else {
    'https://gemini.google.com/app'
}
$argsLogin = @(('--user-data-dir="' + $profile + '"'), ('--load-extension="' + $extension + '"'),
    ('--disable-extensions-except="' + $extension + '"'), '--no-first-run', '--no-default-browser-check',
    '--new-window', $loginUrl)
'login' | Set-Content (Join-Path $agentDir interactive-login)
$process = Start-Process -WindowStyle Normal -FilePath $chrome -ArgumentList $argsLogin -PassThru
$process.Id | Set-Content $pidFile
$env:GEMINI_AGENT_INTERACTIVE_LOGIN = '1'
& node (Join-Path $bridge windows-agent.mjs) login
exit $LASTEXITCODE
