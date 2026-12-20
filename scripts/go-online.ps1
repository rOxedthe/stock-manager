# Starts the stock server + a Cloudflare Tunnel, then points https://ronin-stock.oxclient.workers.dev at it.
# Run from the project folder:  powershell -ExecutionPolicy Bypass -File scripts\go-online.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$logDir = Join-Path $root 'data\logs'
New-Item -ItemType Directory -Force $logDir | Out-Null

# 1. Server (skip if already answering)
$up = $false
try { $up = (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:3000/api/health -TimeoutSec 3).StatusCode -eq 200 } catch {}
if (-not $up) {
  Start-Process -WindowStyle Hidden -FilePath node -ArgumentList '--env-file=.env', '--disable-warning=ExperimentalWarning', 'server.js' `
    -RedirectStandardOutput "$logDir\server.log" -RedirectStandardError "$logDir\server.err.log"
  for ($i = 0; $i -lt 30 -and -not $up; $i++) {
    Start-Sleep 1
    try { $up = (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:3000/api/health -TimeoutSec 2).StatusCode -eq 200 } catch {}
  }
  if (-not $up) { throw "Server did not start. See $logDir\server.err.log" }
}
Write-Host 'Server is running.'

# 2. Tunnel
$cf = Join-Path $root 'bin\cloudflared.exe'
if (-not (Test-Path $cf)) { $cf = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source }
if (-not $cf) { throw 'cloudflared not found (put it in bin\cloudflared.exe or install it).' }
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force
$tlog = "$logDir\tunnel.log"
Remove-Item $tlog -ErrorAction SilentlyContinue
Start-Process -WindowStyle Hidden -FilePath $cf -ArgumentList 'tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:3000', '--logfile', $tlog
$url = $null
for ($i = 0; $i -lt 60 -and -not $url; $i++) {
  Start-Sleep 1
  if (Test-Path $tlog) { $m = Select-String -Path $tlog -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1; if ($m) { $url = $m.Matches[0].Value } }
}
if (-not $url) { throw "Tunnel did not start. See $tlog" }
Write-Host "Tunnel: $url"

# 3. Point the public address at the tunnel
$secret = (Select-String -Path .env -Pattern '^PROXY_SECRET=(.+)$').Matches[0].Groups[1].Value
Push-Location deploy\worker
npx -y wrangler deploy --var "ORIGIN:$url" --var "PROXY_SECRET:$secret" | Out-Host
Pop-Location
Write-Host ''
Write-Host 'ONLINE: https://ronin-stock.oxclient.workers.dev' -ForegroundColor Green
