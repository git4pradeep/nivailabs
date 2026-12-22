# Telugu Movie Agent

Collects Telugu movies released in India between **last Friday and this Friday**, both in theatres and on OTT, and writes a JSON and Markdown report.

For each movie: title (and original title), OTT platforms in India, director, main cast (top 5), genres, original language, TMDB rating, runtime, certification, a 2â€“3 line story, and links.

## Setup

1. Get a free TMDB API key: https://www.themoviedb.org/settings/api (use the "API Key" v3 value).
2. Python 3.10+ (standard library only, nothing to install).

## Run

```powershell
$env:TMDB_API_KEY = "your_key_here"
python agent.py                                  # last Friday -> this Friday
python agent.py --from 2026-12-18 --to 2026-12-25
```

Reports are written to `reports/telugu_movies_<from>_<to>.json` and `.md`.

## Notes

- The window is computed from today: if today is a Friday, "this Friday" is today.
- Data comes from TMDB. Its India OTT listings (`flatrate`) can lag behind the platforms, so a movie can show "not listed yet" on OTT even though it has streamed. Verify before publishing.
- Ratings are TMDB user scores (out of 10), not IMDb or critic scores.
- Stories are TMDB overviews, trimmed to about 3 lines. Reviews are not generated, so there is no invented critique.
## Friday schedule

Two Windows Task Scheduler tasks run every Friday:

- `TeluguMovieAgent-FridayMorning`, 09:00
- `TeluguMovieAgent-FridayAfternoon`, 14:00

Both run `run_friday.ps1`, which reads `TMDB_API_KEY` from your user environment and appends to `reports\run.log`. The afternoon run overwrites the morning report for the same window.

Save the key once (then open a new terminal):
```powershell
setx TMDB_API_KEY "your_key_here"
```

Until the key is saved, scheduled runs log an error and exit. Check the tasks with `Get-ScheduledTask -TaskName TeluguMovieAgent-*`, and remove them with `Unregister-ScheduledTask -TaskName TeluguMovieAgent-FridayMorning -Confirm:$false` (and the same for FridayAfternoon).
