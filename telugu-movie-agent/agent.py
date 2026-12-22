"""
Telugu Movie Agent
------------------
Collects Telugu (te) movies released in India between last Friday and this Friday:
  * theatrical releases
  * digital / OTT releases (with the OTT platforms streaming them in India)

For each movie it gathers: title, original title, OTT platforms, main cast (top 5),
director, genres, original language, rating (TMDB score), runtime, certification,
short story (TMDB overview), and links.

Data source: The Movie Database (TMDB) API, free key at https://www.themoviedb.org/settings/api
Uses only the Python standard library.

Usage (PowerShell):
    $env:TMDB_API_KEY = "your_v3_api_key"
    python agent.py                       # auto window: last Friday -> this Friday
    python agent.py --from 2026-12-18 --to 2026-12-25
    python agent.py --out reports

Outputs: <out>/telugu_movies_<from>_<to>.json and .md
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, timedelta

API = "https://api.themoviedb.org/3"
REGION = "IN"
LANG = "te"
OVERVIEW_MAX_CHARS = 320  # roughly 2-3 lines of story


# ---------- date window ----------

def friday_window(today: date, start: date | None = None, end: date | None = None):
    """Return (last_friday, this_friday). If today is a Friday, 'this Friday' is today."""
    if start and end:
        return start, end
    days_to_friday = (4 - today.weekday()) % 7  # Friday == 4
    this_friday = today + timedelta(days=days_to_friday)
    last_friday = this_friday - timedelta(days=7)
    return last_friday, this_friday


# ---------- HTTP ----------

class TMDB:
    def __init__(self, api_key: str):
        self.api_key = api_key

    def get(self, path: str, **params):
        params["api_key"] = self.api_key
        url = f"{API}{path}?{urllib.parse.urlencode(params)}"
        last_err = None
        for attempt in range(3):
            try:
                with urllib.request.urlopen(url, timeout=30) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                if e.code == 429:  # rate limited: back off and retry
                    time.sleep(2 ** attempt)
                    last_err = e
                    continue
                raise
            except urllib.error.URLError as e:
                last_err = e
                time.sleep(1 + attempt)
        raise RuntimeError(f"TMDB request failed for {path}: {last_err}")

    def discover(self, start: date, end: date, release_type: int):
        """release_type: 3 = theatrical, 4 = digital (OTT)."""
        page, results = 1, []
        while True:
            data = self.get(
                "/discover/movie",
                with_original_language=LANG,
                region=REGION,
                with_release_type=f"{release_type}",
                **{
                    "release_date.gte": start.isoformat(),
                    "release_date.lte": end.isoformat(),
                },
                sort_by="release_date.desc",
                include_adult="false",
                page=page,
            )
            results.extend(data.get("results", []))
            if page >= data.get("total_pages", 1) or page >= 10:
                break
            page += 1
        return results


# ---------- enrichment ----------

def trim_story(text: str) -> str:
    text = " ".join((text or "").split())
    if len(text) <= OVERVIEW_MAX_CHARS:
        return text
    cut = text[:OVERVIEW_MAX_CHARS].rsplit(" ", 1)[0]
    return cut.rstrip(",;:") + "..."


def certification_in(release_dates: dict) -> str:
    for block in release_dates.get("results", []):
        if block.get("iso_3166_1") == REGION:
            for rd in block.get("release_dates", []):
                if rd.get("certification"):
                    return rd["certification"]
    return ""


def enrich(api: TMDB, mid: int) -> dict:
    details = api.get(
        f"/movie/{mid}",
        append_to_response="credits,release_dates,external_ids",
    )
    providers = api.get(f"/movie/{mid}/watch/providers")
    in_providers = providers.get("results", {}).get(REGION, {})

    credits = details.get("credits", {})
    director = [c["name"] for c in credits.get("crew", []) if c.get("job") == "Director"]
    cast = [c["name"] for c in sorted(credits.get("cast", []), key=lambda c: c.get("order", 999))][:5]

    return {
        "tmdb_id": mid,
        "title": details.get("title") or movie.get("title"),
        "original_title": details.get("original_title"),
        "original_language": details.get("original_language"),
        "release_date": details.get("release_date"),
        "genres": [g["name"] for g in details.get("genres", [])],
        "director": director,
        "main_cast": cast,
        "rating_tmdb": round(details.get("vote_average") or 0, 1),
        "votes": details.get("vote_count"),
        "runtime_min": details.get("runtime"),
        "certification_in": certification_in(details.get("release_dates", {})),
        "story": trim_story(details.get("overview")),
        "status": details.get("status"),
        "imdb_id": (details.get("external_ids") or {}).get("imdb_id") or details.get("imdb_id"),
        "tmdb_url": f"https://www.themoviedb.org/movie/{mid}",
        "poster": f"https://image.tmdb.org/t/p/w342{details['poster_path']}" if details.get("poster_path") else "",
        "ott_platforms_in": sorted({p["provider_name"] for p in in_providers.get("flatrate", [])}),
        "rent_buy_in": sorted({p["provider_name"] for p in in_providers.get("rent", []) + in_providers.get("buy", [])}),
        "watch_link_in": in_providers.get("link", ""),
    }


# ---------- collection ----------

def collect(api: TMDB, start: date, end: date) -> list[dict]:
    theatrical = api.discover(start, end, 3)
    digital = api.discover(start, end, 4)

    seen = {}
    for m in theatrical:
        seen.setdefault(m["id"], {"theatrical": False, "ott": False})["theatrical"] = True
    for m in digital:
        seen.setdefault(m["id"], {"theatrical": False, "ott": False})["ott"] = True

    # Only keep titles whose TMDB release date falls in the window (discover filters can be loose)
    candidates = {m["id"]: m for m in theatrical + digital}
    movies = []
    for mid, flags in seen.items():
        m = candidates[mid]
        rd = m.get("release_date") or ""
        if not (start.isoformat() <= rd <= end.isoformat()):
            continue
        info = enrich(api, mid)
        info["in_theatres"] = flags["theatrical"]
        info["on_ott"] = flags["ott"] or bool(info["ott_platforms_in"])
        movies.append(info)

    movies.sort(key=lambda x: (x["release_date"] or "", x["title"] or ""), reverse=True)
    return movies


# ---------- output ----------

def to_markdown(movies: list[dict], start: date, end: date) -> str:
    lines = [
        f"# Telugu movies: {start:%d %b %Y} to {end:%d %b %Y}",
        "",
        f"Total: {len(movies)} | Theatres: {sum(m['in_theatres'] for m in movies)} | OTT: {sum(m['on_ott'] for m in movies)}",
        "",
        "| Title | Release | Theatre / OTT | OTT platforms (IN) | Director | Main cast | Genre | Rating (TMDB) | Runtime | Cert |",
        "|---|---|---|---|---|---|---|---|---|---|",
    ]
    for m in movies:
        status = " / ".join(filter(None, ["Theatre" if m["in_theatres"] else "", "OTT" if m["on_ott"] else ""]))
        lines.append(
            "| {title} ({orig}) | {rd} | {status} | {ott} | {dir} | {cast} | {genre} | {rating} ({votes} votes) | {rt} | {cert} |".format(
                title=m["title"] or "",
                orig=m["original_title"] or "",
                rd=m["release_date"] or "",
                status=status,
                ott=", ".join(m["ott_platforms_in"]) or "not listed yet",
                dir=", ".join(m["director"]) or "n/a",
                cast=", ".join(m["main_cast"]) or "n/a",
                genre=", ".join(m["genres"]) or "n/a",
                rating=m["rating_tmdb"] or "n/a",
                votes=m["votes"] or 0,
                rt=f"{m['runtime_min']} min" if m["runtime_min"] else "n/a",
                cert=m["certification_in"] or "n/a",
            )
        )
    lines += ["", "## Story notes", ""]
    for m in movies:
        lines.append(f"- **{m['title']}** ({m['release_date']}): {m['story'] or 'No overview available.'} [TMDB]({m['tmdb_url']})")
    lines += [
        "",
        "_Source: TMDB (themoviedb.org). OTT platforms are TMDB's India streaming (flatrate) listings and can lag behind the platforms._",
    ]
    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser(description="Collect Telugu movies (theatre + OTT) for a Friday-to-Friday window.")
    ap.add_argument("--from", dest="start", help="Start date YYYY-MM-DD (default: last Friday)")
    ap.add_argument("--to", dest="end", help="End date YYYY-MM-DD (default: this Friday)")
    ap.add_argument("--out", default="reports", help="Output folder")
    args = ap.parse_args()

    key = os.environ.get("TMDB_API_KEY")
    if not key:
        sys.exit("Set TMDB_API_KEY first (free key: https://www.themoviedb.org/settings/api)")

    s = date.fromisoformat(args.start) if args.start else None
    e = date.fromisoformat(args.end) if args.end else None
    start, end = friday_window(date.today(), s, e)

    api = TMDB(key)
    print(f"Collecting Telugu releases {start} -> {end} (region {REGION})...")
    movies = collect(api, start, end)
    print(f"Found {len(movies)} movies.")

    os.makedirs(args.out, exist_ok=True)
    base = os.path.join(args.out, f"telugu_movies_{start}_{end}")
    with open(base + ".json", "w", encoding="utf-8") as f:
        json.dump({"window": [str(start), str(end)], "movies": movies}, f, ensure_ascii=False, indent=2)
    with open(base + ".md", "w", encoding="utf-8") as f:
        f.write(to_markdown(movies, start, end))
    print(f"Wrote {base}.json and {base}.md")

    # Latest result for the website (served from /data/telugu-movies.json)
    site_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "telugu-movies.json")
    os.makedirs(os.path.dirname(site_file), exist_ok=True)
    with open(site_file, "w", encoding="utf-8") as f:
        json.dump({"window": [str(start), str(end)], "movies": movies}, f, ensure_ascii=False, indent=2)
    print(f"Updated website data: {os.path.normpath(site_file)}")


if __name__ == "__main__":
    main()
