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
import difflib
import json
import re
import zlib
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


def dedupe_movies(movies: list[dict]) -> list[dict]:
    """TMDB sometimes has the same film twice (same title and synopsis, different id).
    Keep one record per film: the one with the most votes, then the one with an IMDb id, then the earliest release."""
    best = {}
    for m in movies:
        story = (m.get("story") or "").strip()
        title = (m.get("title") or "").strip().lower()
        if not story:
            key = ("id", m["tmdb_id"])  # no synopsis: cannot tell copies apart, keep it
        else:
            key = (title, story[:200])
        cur = best.get(key)
        rank = (m.get("votes") or 0, 1 if m.get("imdb_id") else 0)
        if cur is None or rank > (cur.get("votes") or 0, 1 if cur.get("imdb_id") else 0):
            best[key] = m
    kept = set(id(m) for m in best.values())
    return [m for m in movies if id(m) in kept]


def month_windows(start: date, end: date):
    """Split [start, end] into calendar months, as (first_day, last_day) pairs."""
    cur = date(start.year, start.month, 1)
    while cur <= end:
        nxt = date(cur.year + (cur.month == 12), cur.month % 12 + 1, 1)
        yield max(cur, start), min(nxt - timedelta(days=1), end)
        cur = nxt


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

    def discover(self, start: date, end: date, release_type: int, lang: str | None = LANG):
        """release_type: 3 = theatrical, 4 = digital (OTT). Runs month by month: TMDB returns at most
        10 pages per query, and a whole year of OTT releases is more than that."""
        results = []
        for s, e in month_windows(start, end):
            results.extend(self._discover_window(s, e, release_type, lang))
        return results

    def _discover_window(self, start: date, end: date, release_type: int, lang: str | None):
        page, results = 1, []
        while True:
            data = self.get(
                "/discover/movie",
                **({"with_original_language": lang} if lang else {}),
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


def india_dates(release_dates: dict) -> tuple[str, str]:
    """Earliest India theatrical (type 3) and digital/OTT (type 4) dates, as YYYY-MM-DD."""
    theatre, digital = [], []
    for block in release_dates.get("results", []):
        if block.get("iso_3166_1") != REGION:
            continue
        for rd in block.get("release_dates", []):
            d = (rd.get("release_date") or "")[:10]
            if rd.get("type") == 3 and d:
                theatre.append(d)
            elif rd.get("type") == 4 and d:
                digital.append(d)
    return (min(theatre) if theatre else ""), (min(digital) if digital else "")


def abroad_ott(release_dates: dict) -> tuple[str, str]:
    """Earliest digital (OTT) release outside India, as (YYYY-MM-DD, country code). ("", "") if none."""
    best = ("", "")
    for block in release_dates.get("results", []):
        code = block.get("iso_3166_1")
        if not code or code == REGION:
            continue
        for rd in block.get("release_dates", []):
            d = (rd.get("release_date") or "")[:10]
            if rd.get("type") == 4 and d and (not best[0] or d < best[0]):
                best = (d, code)
    return best


def load_abroad_entries(path: str) -> list[dict]:
    """Verified outside-India OTT dates from abroad_ott.json: {tmdb_id, country, date, source}."""
    return [e for e in load_json_file(path).get("dates", []) if e.get("tmdb_id")]


def apply_abroad(movies: list[dict], entries: list[dict]) -> None:
    """Set the outside-India OTT date from verified entries. These override TMDB's value."""
    by_id = {int(e["tmdb_id"]): e for e in entries}
    for m in movies:
        e = by_id.get(m.get("tmdb_id"))
        if e:
            m["ott_date_abroad"] = e["date"]
            m["ott_region_abroad"] = e["country"]
            m["ott_abroad_source"] = e.get("source", "")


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

    theatre_date, ott_date = india_dates(details.get("release_dates", {}))
    ott_abroad, ott_region_abroad = abroad_ott(details.get("release_dates", {}))

    return {
        "tmdb_id": mid,
        "title": details.get("title") or "",
        "ott_date_abroad": ott_abroad,
        "ott_region_abroad": ott_region_abroad,
        "original_title": details.get("original_title"),
        "original_language": details.get("original_language"),
        "spoken_languages": [l.get("iso_639_1") for l in details.get("spoken_languages", []) if l.get("iso_639_1")],
        "release_date": details.get("release_date"),
        "theatre_date": theatre_date,
        "ott_date": ott_date,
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

    movies = dedupe_movies(movies)
    movies.sort(key=lambda x: (x["release_date"] or "", x["title"] or ""), reverse=True)
    return movies


def collect_dubbed(api: TMDB, start: date, end: date, known: set, candidates: list | None = None) -> list[dict]:
    """OTT releases whose original language is another language but that have a Telugu audio track.
    Non-Telugu OTT films without Telugu in TMDB's spoken languages are added to `candidates` for manual checking."""
    out = []
    seen = set(known)
    for m in api.discover(start, end, 4, lang=None):
        mid = m["id"]
        if mid in seen:
            continue
        seen.add(mid)
        info = enrich(api, mid)
        if info["original_language"] == LANG:
            continue
        if LANG not in info["spoken_languages"]:
            if candidates is not None:
                candidates.append({
                    "tmdb_id": mid,
                    "title": info["title"],
                    "original_title": info["original_title"],
                    "original_language": info["original_language"],
                    "spoken_languages": info["spoken_languages"],
                    "ott_date": info["ott_date"],
                    "ott_platforms_in": info["ott_platforms_in"],
                    "tmdb_url": info["tmdb_url"],
                })
            continue
        info["in_theatres"] = False
        info["on_ott"] = True
        info["dubbed_telugu"] = True
        out.append(info)
    return out


def load_manual_dubs(folder: str) -> list[dict]:
    """Entries from telugu_dubs/movies.json and telugu_dubs/series.json: non-Telugu films and web series with a Telugu dub.
    Each has tmdb_id; series have media_type "tv" (set in series.json)."""
    out = []
    for name in ("movies.json", "series.json", "filmibeat.json"):  # filmibeat.json is written by filmibeat_agent.py
        for d in load_json_file(os.path.join(folder, name)).get("dubs", []):
            if d.get("tmdb_id"):
                out.append({"media_type": "tv", **d} if name == "series.json" else d)
    for d in load_json_file(os.path.join(folder, "telugu_originals.json")).get("films", []):
        if d.get("tmdb_id"):
            out.append({**d, "telugu_original": True})
    return out


def collect_manual_upcoming(api: TMDB, entries: list[dict], known: set) -> list[dict]:
    """Films from telugu_dubs/upcoming.json: shown on the Upcoming OTT tab (their India OTT date is in the future)."""
    out = []
    for e in entries:
        mid = int(e["tmdb_id"])
        if mid in known:
            continue
        known.add(mid)
        info = enrich(api, mid)
        info["in_theatres"] = False
        info["on_ott"] = False
        out.append(info)
    return out


def collect_manual_dubs(api: TMDB, entries: list[dict], known: set) -> list[dict]:
    """Add the titles listed in telugu_dubs/*.json, whatever TMDB's spoken-language data says."""
    out = []
    for entry in entries:
        mid = int(entry["tmdb_id"])
        if mid in known:
            continue
        known.add(mid)
        if entry.get("media_type") == "tv":
            info = enrich_tv(api, mid)
        else:
            info = enrich(api, mid)
        # Telugu release titles (for search), e.g. a Tamil film released in Telugu under another name
        info["telugu_titles"] = entry.get("telugu_titles", [])
        if entry.get("display_title"):  # show the Telugu release name as the card title (TMDB keeps the original)
            info["title"] = entry["display_title"]
        if entry.get("telugu_original"):
            # A Telugu film that TMDB labels with another language: its dates decide the tabs, not a dub flag
            info["original_language"] = LANG
            info["in_theatres"] = bool(info["theatre_date"])
            info["on_ott"] = bool(info["ott_platforms_in"] or info["ott_date"])
            out.append(info)
            continue
        info["in_theatres"] = False
        info["on_ott"] = True
        info["dubbed_telugu"] = True
        out.append(info)
    return out


def discover_upcoming(api: TMDB, today: date, days: int = 180) -> list[dict]:
    """Movies with an India digital (OTT) release date after today, including direct-to-OTT titles."""
    seen, out = set(), []
    for m in api.discover(today + timedelta(days=1), today + timedelta(days=days), 4):
        if m["id"] not in seen:
            seen.add(m["id"])
            out.append(m["id"])
    return out


def discover_tv(api: TMDB, since: date) -> list[int]:
    """Telugu TV series on a subscription (flatrate) service in India, first aired on or after `since`."""
    ids, page = [], 1
    while True:
        data = api.get(
            "/discover/tv",
            with_original_language=LANG,
            watch_region=REGION,
            with_watch_monetization_types="flatrate",
            **{"first_air_date.gte": since.isoformat()},
            sort_by="first_air_date.desc",
            include_adult="false",
            page=page,
        )
        ids.extend(r["id"] for r in data.get("results", []))
        if page >= data.get("total_pages", 1) or page >= 10:
            break
        page += 1
    return list(dict.fromkeys(ids))


def discover_tv_any(api: TMDB, since: date) -> list[dict]:
    """Non-Telugu series on a subscription service in India, first aired on or after `since` (for dub checks)."""
    out, page = [], 1
    while True:
        data = api.get(
            "/discover/tv",
            watch_region=REGION,
            with_watch_monetization_types="flatrate",
            **{"first_air_date.gte": since.isoformat()},
            sort_by="first_air_date.desc",
            include_adult="false",
            page=page,
        )
        out.extend(data.get("results", []))
        if page >= data.get("total_pages", 1) or page >= 10:
            break
        page += 1
    return [r for r in out if r.get("original_language") != LANG]


def enrich_tv(api: TMDB, tid: int) -> dict:
    """Same fields as a movie, with media_type "tv". TMDB gives no India OTT date for series, so ott_date stays empty."""
    details = api.get(f"/tv/{tid}", append_to_response="credits,external_ids")
    providers = api.get(f"/tv/{tid}/watch/providers")
    in_providers = providers.get("results", {}).get(REGION, {})

    credits = details.get("credits", {})
    cast = [c["name"] for c in sorted(credits.get("cast", []), key=lambda c: c.get("order", 999))][:5]
    runtimes = details.get("episode_run_time") or []

    return {
        "tmdb_id": tid,
        "media_type": "tv",
        "title": details.get("name") or "",
        "original_title": details.get("original_name"),
        "original_language": details.get("original_language"),
        "spoken_languages": [],
        "release_date": details.get("first_air_date") or "",
        "theatre_date": "",
        "ott_date": "",
        "genres": [g["name"] for g in details.get("genres", [])],
        "director": [c["name"] for c in details.get("created_by", [])],
        "main_cast": cast,
        "rating_tmdb": round(details.get("vote_average") or 0, 1),
        "votes": details.get("vote_count"),
        "runtime_min": runtimes[0] if runtimes else None,
        "seasons": details.get("number_of_seasons"),
        "episodes": details.get("number_of_episodes"),
        "certification_in": "",
        "story": trim_story(details.get("overview")),
        "status": details.get("status"),
        "imdb_id": (details.get("external_ids") or {}).get("imdb_id"),
        "tmdb_url": f"https://www.themoviedb.org/tv/{tid}",
        "poster": f"https://image.tmdb.org/t/p/w342{details['poster_path']}" if details.get("poster_path") else "",
        "ott_platforms_in": sorted({p["provider_name"] for p in in_providers.get("flatrate", [])}),
        "rent_buy_in": sorted({p["provider_name"] for p in in_providers.get("rent", []) + in_providers.get("buy", [])}),
        "watch_link_in": in_providers.get("link", ""),
    }


def collect_tv(api: TMDB, since: date) -> list[dict]:
    """Telugu web series streaming in India now (only series with at least one subscription platform)."""
    out = []
    for tid in discover_tv(api, since):
        info = enrich_tv(api, tid)
        if info["ott_platforms_in"]:
            info["in_theatres"] = False
            info["on_ott"] = True
            out.append(info)
    return out


def load_google_ratings(path: str) -> dict:
    """Optional file: {"<movie title>": {"rating": 7.4, "source": "Google (IMDb)"}} on a 10-point scale."""
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as f:
        return json.load(f)


MIN_TMDB_VOTES = 50  # below this, TMDB's score is too noisy to use on its own
MIN_IMDB_VOTES = 1  # any IMDb score is fetched; released films with few votes are adjusted down (see imdb_factor)


def imdb_factor(votes: int) -> float:
    """Adjustment for an IMDb-only score, by number of IMDb votes: <100 halved, 100-999 x2/3, 1000+ x3/4."""
    if votes < 100:
        return 0.5
    if votes < 1000:
        return 2 / 3
    return 0.75


def fetch_imdb_ratings(movies: list[dict], omdb_key: str) -> dict:
    """IMDb ratings (out of 10) via OMDb, keyed by movie title. Needs OMDB_API_KEY."""
    out = {}
    for m in movies:
        imdb_id = m.get("imdb_id")
        if not imdb_id or not m.get("title"):
            continue
        url = "https://www.omdbapi.com/?" + urllib.parse.urlencode({"i": imdb_id, "apikey": omdb_key})
        try:
            with urllib.request.urlopen(url, timeout=20) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except (urllib.error.URLError, json.JSONDecodeError):
            continue
        value = data.get("imdbRating")
        raw_votes = data.get("imdbVotes") or ""
        votes = int(raw_votes.replace(",", "")) if raw_votes and raw_votes != "N/A" else 0
        if data.get("Response") == "True" and value and value != "N/A" and votes >= MIN_IMDB_VOTES:
            out[m["title"]] = {"rating": float(value), "source": "IMDb", "votes": votes}
    return out


REVIEW_SITES = ["GreatAndhra", "Tupaki", "IdleBrain", "M9", "123Telugu", "Gulte", "TheHansIndia", "Letterboxd"]
REVIEW_GROUP_1 = ["GreatAndhra", "Tupaki", "123Telugu", "Letterboxd"]
REVIEW_GROUP_2 = ["IdleBrain", "M9", "Gulte", "TheHansIndia"]


def load_json_file(path: str) -> dict:
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as f:
        return json.load(f)


RECHECK_AT = 6.0      # a rating at or above this must be confirmed by 2 independent sources
MIN_CONFIRMATIONS = 2


def combine_rating(info: dict, sources: dict, released: bool = True) -> tuple[float | None, str, int]:
    """Rating on a 10-point scale, using the first source that has a score:
      1. Average of review-site scores (out of 5, doubled): GreatAndhra, Tupaki, IdleBrain, M9, 123Telugu.
      2. Average of TMDB (if 10+ votes) and IMDb (from OMDb).
      3. Manual Google rating from google_ratings.json, if you add one."""
    title, orig = info["title"], info["original_title"] or ""

    # A checked value in rating_overrides.json wins over every automatic source.
    ov = sources.get("override", {}).get(title) or sources.get("override", {}).get(orig)
    if ov and ov.get("rating") is not None:
        return round(float(ov["rating"]), 1), ov.get("source", "Manual check"), MIN_CONFIRMATIONS

    # Stop at the first group that has any score: the scores in that group are averaged and used as they are.
    # Group 1: GreatAndhra, Tupaki, 123Telugu. Group 2 (only if group 1 is empty): IdleBrain, M9, Gulte, The Hans India.
    reviews = sources.get("review", {}).get(title) or sources.get("review", {}).get(orig) or {}
    for group in (REVIEW_GROUP_1, REVIEW_GROUP_2):
        scores = [(site, reviews[site]) for site in group if reviews.get(site) is not None]
        if scores:
            names = [site for site, _ in scores]
            avg = sum(v for _, v in scores) / len(scores)
            # A review score is final, so it is counted as confirmed (no 2-source recheck).
            return round(avg * 2, 1), "Reviews: " + ", ".join(names), MIN_CONFIRMATIONS

    parts, names = [], []
    if (info["votes"] or 0) >= MIN_TMDB_VOTES and info["rating_tmdb"]:
        parts.append(info["rating_tmdb"])
        names.append("TMDB")
    imdb = sources.get("imdb", {}).get(title) or sources.get("imdb", {}).get(orig)
    if imdb and imdb.get("rating"):
        parts.append(float(imdb["rating"]))
        names.append("IMDb")
    if parts and names == ["IMDb"] and released:
        # IMDb only, for a released film: adjusted by the number of IMDb votes (rule set by the user)
        votes = imdb.get("votes", 0)
        f = imdb_factor(votes)
        return round(parts[0] * f, 1), f"IMDb only (adjusted x{f:.2f}, {votes:,} votes)", 1
    if parts:
        return round(sum(parts) / len(parts), 1), " + ".join(names), len(parts)

    g = sources.get("google", {}).get(title) or sources.get("google", {}).get(orig)
    if g and g.get("rating"):
        # A manual entry can list several sources; "confirmations" gives their count (default 1).
        return round(float(g["rating"]), 1), g.get("source", "Google"), int(g.get("confirmations", 1))
    return None, "", 0


def tag(info: dict, today: date, sources: dict) -> dict:
    """Set the page categories for one movie."""
    t = today.isoformat()
    theatre = info["theatre_date"] or info["release_date"] or ""
    ott = info["ott_date"] or ""
    released = (theatre and theatre <= t) or (ott and ott <= t)

    info["rating"], info["rating_source"], confirmations = combine_rating(info, sources, released)
    # Rule: a rating of 6 or more needs at least 2 independent sources. Otherwise it is flagged
    # for recheck, is not shown as Recommended, and is listed in the run log.
    info["recheck"] = bool(info["rating"] is not None and info["rating"] >= RECHECK_AT
                           and confirmations < MIN_CONFIRMATIONS)
    if info["recheck"]:
        print("RECHECK rating %s for %s: only %d source(s)" % (info["rating"], info["title"], confirmations))
    info["now_in_theatres"] = bool(theatre and theatre <= t and (not ott or ott > t)
                                   and (today - date.fromisoformat(theatre)).days <= 56)
    info["now_on_ott"] = bool((ott and ott <= t) or (not ott and info["ott_platforms_in"]))
    info["upcoming_ott"] = bool(ott and ott > t)
    # Recommended: rated 6 or more, and not waiting for a recheck (the recheck runs first).
    info["recommended"] = bool(released and info["rating"] is not None and info["rating"] >= 6 and not info["recheck"]
                               and info["title"] not in sources.get("not_recommended", set()))
    # One Time Watch: rated 5 to under 6 (not recommended)
    info["one_time_watch"] = bool(released and info["rating"] is not None and 5 <= info["rating"] < 6)
    return info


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


def auto_norm(title: str) -> str:
    return re.sub(r"[^a-z0-9]", "", title.lower().replace("&", "and"))


def same_film(a: str, b: str, da: str = "", db: str = "") -> bool:
    """Same film? Same name, one name plus a subtitle, or a Telugu title with the same release date
    as the TMDB title (e.g. Jana Nayakudu / Jana Nayagan). Mirrors greatandhra_agent.py."""
    na, nb = auto_norm(a), auto_norm(b)
    if not na or not nb:
        return False
    if na == nb or difflib.SequenceMatcher(None, na, nb).ratio() >= 0.88:
        return True
    short, long_ = sorted((na, nb), key=len)
    if len(short) >= 8 and long_.startswith(short):
        return True
    if da and db and abs((date.fromisoformat(da) - date.fromisoformat(db)).days) <= 2:
        first = lambda t: re.sub(r"[^a-z]", "", re.split(r"[\s:,-]+", t.lower())[0])
        if difflib.SequenceMatcher(None, na, nb).ratio() >= 0.6 or (len(first(a)) >= 4 and first(a) == first(b)):
            return True
    return False


def collect_auto_films(folder: str, movies: list[dict]) -> list[dict]:
    """Telugu releases TMDB does not have, found by greatandhra_agent.py (telugu_dubs/auto_films.json).
    Skips any film already in the list, so a film that later appears in TMDB is not duplicated."""
    out = []
    known = [(m.get("title", ""), m.get("release_date") or "") for m in movies]
    for e in load_json_file(os.path.join(folder, "auto_films.json")).get("films", []):
        title = e["title"]
        rel = e.get("release_date") or ""
        if any(same_film(title, t, rel, d) for t, d in known):
            continue
        # Stable negative id: never collides with a TMDB id, and the same film keeps the same id.
        mid = -(zlib.crc32(title.encode("utf-8")) % 10**9) - 1
        out.append({
            "tmdb_id": mid, "title": title, "original_title": title, "original_language": LANG,
            "ott_date_abroad": "", "ott_region_abroad": "", "spoken_languages": [LANG],
            "release_date": rel, "theatre_date": rel, "ott_date": "", "genres": [], "director": [],
            "main_cast": [], "rating_tmdb": 0, "votes": 0, "runtime_min": None, "certification_in": "",
            "story": "", "status": "Released (auto)", "imdb_id": None, "tmdb_url": "", "poster": "",
            "ott_platforms_in": [], "rent_buy_in": [], "watch_link_in": "",
            "auto_score": e.get("score"), "auto_source": e.get("review_url", ""), "media_type": "movie",
        })
        known.append((title, rel))
    return out


def main():
    ap = argparse.ArgumentParser(description="Collect Telugu movies (theatre + OTT) for a Friday-to-Friday window.")
    ap.add_argument("--from", dest="start", help="Start date YYYY-MM-DD (default: last Friday)")
    ap.add_argument("--to", dest="end", help="End date YYYY-MM-DD (default: this Friday)")
    ap.add_argument("--out", default="reports", help="Output folder")
    ap.add_argument("--dub-days", type=int, default=None,
                    help="Only check OTT releases from the last N days for Telugu dubs (the scheduled run uses 14). "
                         "Dubs found in earlier runs are kept. Default: the whole year.")
    args = ap.parse_args()

    key = os.environ.get("TMDB_API_KEY")
    if not key:
        sys.exit("Set TMDB_API_KEY first (free key: https://www.themoviedb.org/settings/api)")

    s = date.fromisoformat(args.start) if args.start else None
    e = date.fromisoformat(args.end) if args.end else None
    start, end = friday_window(date.today(), s, e)

    api = TMDB(key)
    today = date.today()
    here = os.path.dirname(os.path.abspath(__file__))
    review = load_json_file(os.path.join(here, "review_ratings.json"))
    manual_google = load_json_file(os.path.join(here, "google_ratings.json"))

    # The website list covers the whole year by default, so a Friday run never drops older titles.
    if args.start or args.end:
        coll_start, coll_end = start, end
    else:
        # Include the window's Friday too, so a release on 1 Jan (next year) is not cut off
        # Start at the 1st of the month that is 31 days before today
        anchor = today - timedelta(days=31)
        coll_start, coll_end = date(anchor.year, anchor.month, 1), max(date(today.year, 12, 31), end)

    print(f"Collecting Telugu releases {coll_start} -> {coll_end} (region {REGION})...")
    movies = collect(api, coll_start, coll_end)

    # OTT releases dubbed into Telugu (original language is another language)
    print("Collecting Telugu-dubbed OTT releases...")
    known = {m["tmdb_id"] for m in movies}
    manual = collect_manual_dubs(api, load_manual_dubs(os.path.join(here, "telugu_dubs")), known)
    movies.extend(manual)
    # With --dub-days, only the recent OTT releases are checked for dubs
    dub_start = today - timedelta(days=args.dub_days) if args.dub_days else coll_start
    print(f"Checking OTT releases {dub_start} -> {coll_end} for Telugu dubs...")
    candidates = []
    dubbed = collect_dubbed(api, dub_start, coll_end, known, candidates)
    print(f"Dubbed titles found: {len(manual)} listed manually, {len(dubbed)} from TMDB")
    movies.extend(dubbed)
    if args.dub_days:
        # Keep dubs found by earlier runs (outside the recent window) from the current website data
        site_file = os.path.join(here, "..", "data", "telugu-movies.json")
        ids = {m["tmdb_id"] for m in movies}
        carried = [m for m in load_json_file(site_file).get("movies", [])
                   if m.get("dubbed_telugu") and m["tmdb_id"] not in ids]
        movies.extend(carried)
        print(f"Kept {len(carried)} dubs from earlier runs")
    # Non-Telugu OTT films with no Telugu in TMDB's data: check these by hand for a Telugu dub
    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "dub_candidates.json"), "w", encoding="utf-8") as f:
        json.dump({"generated": today.isoformat(), "window": [str(coll_start), str(coll_end)], "candidates": candidates},
                  f, ensure_ascii=False, indent=2)
    print(f"Dub candidates to check by hand: {len(candidates)} (written to {os.path.join(args.out, 'dub_candidates.json')})")

    # Upcoming OTT releases (dated after today), kept separate from the window
    known = {m["tmdb_id"] for m in movies}
    print("Collecting upcoming OTT releases...")
    for mid in discover_upcoming(api, today):
        if mid in known:
            continue
        info = enrich(api, mid)
        if info["original_language"] != LANG:
            continue
        info["in_theatres"] = False
        info["on_ott"] = False
        movies.append(info)
        known.add(mid)

    # Telugu web series streaming on OTT in India (shown in their own tab on the website)
    print("Collecting Telugu web series on OTT...")
    series = collect_tv(api, coll_start)
    print(f"Web series found: {len(series)}")
    movies.extend(series)

    # Non-Telugu series on OTT in India: TMDB has no spoken-language data for series, so all go to the manual check list
    series_candidates = [
        {
            "tmdb_id": r["id"],
            "title": r.get("name") or "",
            "original_title": r.get("original_name"),
            "original_language": r.get("original_language"),
            "first_air_date": r.get("first_air_date") or "",
            "tmdb_url": f"https://www.themoviedb.org/tv/{r['id']}",
        }
        for r in discover_tv_any(api, dub_start)
    ]
    print(f"Non-Telugu series on OTT to check for Telugu dubs: {len(series_candidates)}")
    with open(os.path.join(args.out, "dub_candidates.json"), "w", encoding="utf-8") as f:
        json.dump({"generated": today.isoformat(), "window": [str(coll_start), str(coll_end)],
                   "candidates": candidates, "series": series_candidates},
                  f, ensure_ascii=False, indent=2)

    # IMDb ratings via OMDb (free key). Used only when no review-site score exists.
    omdb_key = os.environ.get("OMDB_API_KEY")
    imdb = {}
    if omdb_key:
        print("Fetching IMDb ratings from OMDb...")
        imdb = fetch_imdb_ratings(movies, omdb_key)
        print(f"IMDb ratings found for {len(imdb)} titles.")
    else:
        print("OMDB_API_KEY not set: skipping IMDb ratings.")

    movies.extend(collect_auto_films(os.path.join(here, "telugu_dubs"), movies))
    movies = dedupe_movies(movies)
    upcoming_films = load_json_file(os.path.join(here, "telugu_dubs", "upcoming.json")).get("films", [])
    upcoming_extra = collect_manual_upcoming(api, upcoming_films, {m["tmdb_id"] for m in movies})
    movies.extend(upcoming_extra)
    apply_abroad(movies, load_abroad_entries(os.path.join(here, "abroad_ott.json")))

    manual_override = load_json_file(os.path.join(here, "rating_overrides.json"))
    # Link to each review score (review_urls.json): shown with the rating so a reader can check it
    review_urls = load_json_file(os.path.join(here, "review_urls.json"))
    sources = {"review": review, "imdb": imdb, "google": manual_google, "override": manual_override}
    sources["not_recommended"] = set(load_json_file(os.path.join(here, "not_recommended.json")).get("titles", []))
    for m in movies:
        m["rating_links"] = review_urls.get(m["title"], {})
        if m.get("auto_score") is not None:
            sources["review"].setdefault(m["title"], {}).setdefault("GreatAndhra", m["auto_score"])
        tag(m, today, sources)
        if m.get("media_type") == "tv":
            # Series have no theatre run, so they are only ever "on OTT" (never in theatres or upcoming)
            m["now_in_theatres"] = False
            m["now_on_ott"] = bool(m["ott_platforms_in"])
            m["upcoming_ott"] = False
    # Films announced for OTT with no date yet (telugu_dubs/upcoming.json) stay on the Upcoming tab until they stream
    announced = {int(e["tmdb_id"]) for e in upcoming_films}
    for m in movies:
        if m.get("media_type") != "tv" and m.get("tmdb_id") in announced and not m["now_on_ott"]:
            m["upcoming_ott"] = True
    print(f"Found {len(movies)} movies.")

    os.makedirs(args.out, exist_ok=True)
    base = os.path.join(args.out, f"telugu_movies_{start}_{end}")
    with open(base + ".json", "w", encoding="utf-8") as f:
        json.dump({"window": [str(start), str(end)], "movies": movies}, f, ensure_ascii=False, indent=2)
    in_window = [m for m in movies if start.isoformat() <= (m["release_date"] or "") <= end.isoformat()]
    with open(base + ".md", "w", encoding="utf-8") as f:
        f.write(to_markdown(in_window, start, end))
    print(f"Wrote {base}.json and {base}.md")

    # Latest result for the website (served from /data/telugu-movies.json)
    # Films usually open in the USA a day before India, so the site shows that US date for theatre releases.
    for m in movies:
        if m.get("theatre_date"):
            m["theatre_date_us"] = (date.fromisoformat(m["theatre_date"]) - timedelta(days=1)).isoformat()
    site_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "telugu-movies.json")
    os.makedirs(os.path.dirname(site_file), exist_ok=True)

    # Merge into the existing website list instead of replacing it: titles from this run
    # replace the same tmdb_id, older titles are kept, and the window covers both ranges.
    previous = load_json_file(site_file)
    merged = {}
    for m in previous.get("movies", []):
        merged[m.get("tmdb_id") or m.get("title")] = m
    for m in movies:
        merged[m.get("tmdb_id") or m.get("title")] = m
    window = [str(coll_start), str(coll_end)]
    if previous.get("window"):
        window = [min(previous["window"][0], window[0]), max(previous["window"][1], window[1])]
    with open(site_file, "w", encoding="utf-8") as f:
        json.dump(
            {"generated": today.isoformat(), "window": window, "movies": list(merged.values())},
            f, ensure_ascii=False, indent=2,
        )
    print(f"Updated website data: {os.path.normpath(site_file)}")


if __name__ == "__main__":
    main()
