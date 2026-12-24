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
& $python -I agent.py --out reports --dub-days 14 *>> $log
$agentExit = $LASTEXITCODE

# Second source: check the new OTT candidates on FilmiBeat, then merge its finds into the list
if ($agentExit -eq 0) {
    & $python -I filmibeat_agent.py --candidates reports\dub_candidates.json --out reports *>> $log
    # Films TMDB does not have yet, found from GreatAndhra reviews (telugu_dubs/auto_films.json)
    & $python -I greatandhra_agent.py --out reports *>> $log
    & $python -I agent.py --out reports --dub-days 14 *>> $log
    $agentExit = $LASTEXITCODE
}
Add-Content -Path $log -Value "$(Get-Date -Format s) END exit=$agentExit"

# Publish the refreshed list to the website (repo root = parent of this folder)
if ($agentExit -eq 0) {
    $ErrorActionPreference = "Continue"
    $repo = Split-Path -Parent $here
    Set-Location $repo
    git add data/telugu-movies.json *>> $log
    git diff --cached --quiet
    if ($LASTEXITCODE -ne 0) {
        $msg = "Update Telugu movie list $(Get-Date -Format yyyy-MM-dd)`n`nCo-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>"
        git commit -q -m $msg *>> $log
        git push origin main *>> $log
        Add-Content -Path $log -Value "$(Get-Date -Format s) PUBLISHED exit=$LASTEXITCODE"
    } else {
        Add-Content -Path $log -Value "$(Get-Date -Format s) No changes to publish"
    }
}
exit $agentExit
