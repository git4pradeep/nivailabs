# Runs the Telugu Movie Agent for the current Friday-to-Friday window.
# Scheduled by Windows Task Scheduler (Friday 09:00 and 14:00).
# Needs the TMDB_API_KEY user environment variable (set once with setx, see README).

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$python = "C:\Users\admin\miniconda3\python.exe"
$logDir = Join-Path $here "reports"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir "run.log"

$key = [Environment]::GetEnvironmentVariable("TMDB_API_KEY", "User")
if (-not $key) {
    Add-Content -Path $log -Value "$(Get-Date -Format s) ERROR: TMDB_API_KEY is not set for this user."
    exit 1
}
$env:TMDB_API_KEY = $key

Set-Location $here
Add-Content -Path $log -Value "$(Get-Date -Format s) START"
& $python -I agent.py --out reports *>> $log
Add-Content -Path $log -Value "$(Get-Date -Format s) END exit=$LASTEXITCODE"
exit $LASTEXITCODE
