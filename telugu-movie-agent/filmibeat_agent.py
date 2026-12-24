"""
FilmiBeat check (second source for Telugu dubs)
-----------------------------------------------
Works in two steps, TMDB first:

1. Candidates: the OTT movies TMDB shows in India without a Telugu audio track (dub_candidates.json,
   written by agent.py). Each one's FilmiBeat OTT page is checked for a language list that includes Telugu.
2. Missing titles: titles on FilmiBeat's Telugu OTT listing that are not in the TMDB data (data/telugu-movies.json).
   Each is found on TMDB by search, then its FilmiBeat page is checked the same way.
   Only titles that pass are added, so a title that only FilmiBeat lists is never added on its word alone.

Matches go to telugu_dubs/filmibeat.json, which agent.py reads like the manual list (it enriches them from TMDB).
Titles that could not be checked go to the report for review.

Uses only the Python standard library. Needs TMDB_API_KEY for step 2. Pages are fetched one at a time with a pause.

Usage:
    python filmibeat_agent.py --candidates <out>/dub_candidates.json --out <out>
"""

import argparse
import html
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date

BASE = "https://filmibeat.com"
UA = "Mozilla/5.0 (compatible; telugu-movie-check/1.0)"
PAUSE = 1.0  # seconds between requests
TMDB_API = "https://api.themoviedb.org/3"
LISTINGS = [
    f"{BASE}/top-listing/new-ott-releases-this-week-in-telugu-2026-aha-prime-video-netflix-zee5-hotstar-sunnxt-and-sonyliv-6-1079.html",
]

# FilmiBeat section folders per original language; others fall back to all of these
FOLDERS = {"ta": ["tamil"], "ml": ["malayalam"], "kn": ["kannada"], "te": ["telugu"],
           "hi": ["bollywood"], "en": ["hollywood"]}
ALL_FOLDERS = ["tamil", "malayalam", "kannada", "bollywood", "hollywood"]
FOLDER_LANG = {"tamil": "ta", "malayalam": "ml", "kannada": "kn", "bollywood": "hi", "hollywood": "en", "telugu": "te"}


def slugify(title: str) -> str:
    s = (title or "").lower().replace("&", " and ").replace("'", "").replace("\u2019", "")
    s = re.sub(r"[^a-z0-9]+", "-", s)
    return s.strip("-")


def norm(title: str) -> str:
    return re.sub(r"[^a-z0-9]", "", html.unescape(title or "").lower())


def fetch(url: str) -> str | None:
    """Return the page text, or None if it is missing or cannot be fetched."""
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError):
        return None


def tmdb_get(path: str, **params) -> dict:
    params["api_key"] = os.environ.get("TMDB_API_KEY", "")
    with urllib.request.urlopen(f"{TMDB_API}{path}?{urllib.parse.urlencode(params)}", timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def text_of(page: str) -> str:
    page = re.sub(r"(?is)<(script|style).*?</\1>", " ", page)
    return html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", page)))


def page_title(page: str) -> str:
    m = re.search(r"(?is)<title>(.*?)</title>", page)
    return html.unescape(m.group(1)) if m else ""


def telugu_evidence(text: str) -> str | None:
    """A sentence that lists languages and includes Telugu, e.g. 'in five languages: Tamil, Telugu, ...'."""
    for sentence in re.split(r"(?<=[.!?])\s+", text):
        s = sentence.strip()
        if 40 <= len(s) <= 400 and re.search(r"languages?|audio|dubbed", s, re.I) and re.search(r"\bTelugu\b", s):
            if not re.search(r"Telugu (cinema|film industry|movies? news)", s, re.I):
                return s
    return None


def ott_page(title: str, folders: list[str], ott_year: str) -> tuple[str, str] | tuple[None, None]:
    """Find the FilmiBeat OTT page for a title in the first folder that has one. Returns (url, page)."""
    slug = slugify(title)
    slugs = [slug] + ([f"{slug}-{ott_year}"] if ott_year else [])
    for folder in folders:
        for s in slugs:
            u = f"{BASE}/{folder}/movies/{s}/ott.html"
            p = fetch(u)
            time.sleep(PAUSE)
            # A missing slug redirects to a generic listing page; the title must appear in the page title
            if p and slug.replace("-", "") in norm(page_title(p)):
                return u, p
    return None, None


def check_page(title: str, folders: list[str], ott_year: str) -> tuple[str | None, str]:
    """Return (evidence, reason). Evidence is set only when the FilmiBeat language list names Telugu."""
    if not slugify(title):
        return None, "no usable title"
    url, page = ott_page(title, folders, ott_year)
    if not page:
        return None, "no FilmiBeat OTT page for this title"
    evidence = telugu_evidence(text_of(page))
    if not evidence:
        return None, "page found, no Telugu in its language list"
    return f"FilmiBeat ({url.replace(BASE, '')}): \"{evidence}\"", "matched"


def check_candidates(candidates: list[dict]) -> tuple[list[dict], list[dict]]:
    matches, unmatched = [], []
    for i, m in enumerate(candidates, 1):
        folders = FOLDERS.get(m.get("original_language"), ALL_FOLDERS)
        evidence, reason = check_page(m["title"], folders, (m.get("ott_date") or "")[:4])
        if evidence:
            matches.append({"tmdb_id": m["tmdb_id"], "title": m["title"],
                            "original_language": m.get("original_language"), "note": evidence})
            print(f"[{i}/{len(candidates)}] MATCH {m['title']}")
        else:
            unmatched.append({"tmdb_id": m["tmdb_id"], "title": m["title"], "reason": reason})
    return matches, unmatched


def listing_titles(url: str) -> list[dict]:
    """Movies on a FilmiBeat listing page, from their links: [{title, folder, slug}]. Telugu-section films are included."""
    page = fetch(url)
    if not page:
        print(f"Could not load listing: {url}")
        return []
    out, seen = [], set()
    pattern = r'<a[^>]+href="(?:https?://www\.filmibeat\.com)?/(' + "|".join(ALL_FOLDERS + ["telugu"]) + r')/movies/([a-z0-9-]+)\.html"[^>]*>(.*?)</a>'
    for folder, slug, inner in re.findall(pattern, page, re.S):
        if (folder, slug) in seen:
            continue
        seen.add((folder, slug))
        title = html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", inner))).strip()
        out.append({"title": title or slug.replace("-", " "), "folder": folder, "slug": slug})
    return out


def find_on_tmdb(title: str, lang: str | None) -> dict | None:
    """The TMDB movie for a title, from 2026 releases in the language, or None if not sure."""
    data = tmdb_get("/search/movie", query=title, region="IN", include_adult="false")
    for r in data.get("results", []):
        if not (r.get("release_date") or "").startswith("2026"):
            continue
        if lang and lang not in ("hi", "en") and r.get("original_language") != lang:
            continue
        if norm(r.get("title")) == norm(title) or norm(r.get("original_title")) == norm(title):
            return r
    return None


def check_missing(tmdb_titles: set, listings: list[dict]) -> tuple[list[dict], list[dict]]:
    """Listing titles that TMDB does not have, found on TMDB and confirmed on FilmiBeat."""
    matches, unmatched = [], []
    for item in listings:
        if item["folder"] == "telugu":
            continue  # Telugu originals come from TMDB's Telugu list already
        if norm(item["title"]) in tmdb_titles:
            continue
        lang = FOLDER_LANG.get(item["folder"])
        if not os.environ.get("TMDB_API_KEY"):
            unmatched.append({"tmdb_id": None, "title": item["title"], "reason": "TMDB_API_KEY not set"})
            continue
        r = find_on_tmdb(item["title"], lang)
        if not r:
            unmatched.append({"tmdb_id": None, "title": item["title"], "reason": "not found on TMDB for 2026"})
            continue
        evidence, reason = check_page(item["title"], [item["folder"]], "")
        if not evidence:
            unmatched.append({"tmdb_id": r["id"], "title": item["title"], "reason": reason})
            continue
        matches.append({"tmdb_id": r["id"], "title": item["title"],
                        "original_language": r.get("original_language"), "note": "Found on FilmiBeat listing, not in TMDB data. " + evidence})
        print(f"MISSING-FROM-TMDB MATCH {item['title']} (tmdb {r['id']})")
    return matches, unmatched


def main():
    ap = argparse.ArgumentParser(description="Check FilmiBeat for Telugu dubs: TMDB candidates first, then titles TMDB is missing.")
    ap.add_argument("--candidates", required=True, help="dub_candidates.json written by agent.py")
    ap.add_argument("--out", required=True, help="Folder for the report (dubs file is written to telugu_dubs/)")
    ap.add_argument("--listing", action="append", default=None, help="FilmiBeat listing URL (repeatable; default: this week's Telugu OTT list)")
    ap.add_argument("--langs", default=None, help="Only check candidates in these original languages, e.g. ta,ml,kn,hi (default: all)")
    args = ap.parse_args()

    here = os.path.dirname(os.path.abspath(__file__))
    with open(args.candidates, encoding="utf-8") as f:
        candidates = json.load(f).get("candidates", [])
    site = os.path.join(here, "..", "data", "telugu-movies.json")
    with open(site, encoding="utf-8") as f:
        tmdb_movies = json.load(f).get("movies", [])
    tmdb_titles = set()
    for m in tmdb_movies:
        tmdb_titles.add(norm(m.get("title")))
        tmdb_titles.add(norm(m.get("original_title")))

    if args.langs:
        wanted = set(args.langs.split(","))
        candidates = [c for c in candidates if c.get("original_language") in wanted]
    print(f"Step 1: checking {len(candidates)} TMDB OTT candidates on FilmiBeat...")
    matches, unmatched = check_candidates(candidates)

    listings = []
    for url in (args.listing or LISTINGS):
        listings += listing_titles(url)
    print(f"Step 2: {len(listings)} titles on FilmiBeat listing(s), checking those TMDB does not have...")
    more, missed = check_missing(tmdb_titles, listings)
    matches += more
    unmatched += missed

    today = date.today().isoformat()
    dubs_file = os.path.join(here, "telugu_dubs", "filmibeat.json")
    # Merge with matches from earlier runs, so a short window does not drop older finds
    earlier = {}
    if os.path.exists(dubs_file):
        with open(dubs_file, encoding="utf-8") as f:
            earlier = {d["tmdb_id"]: d for d in json.load(f).get("dubs", []) if d.get("tmdb_id")}
    for match in matches:
        earlier[match["tmdb_id"]] = match
    with open(dubs_file, "w", encoding="utf-8") as f:
        json.dump({"_about": "Telugu dubs found on FilmiBeat by filmibeat_agent.py. Matches from earlier runs are kept.",
                   "generated": today, "dubs": list(earlier.values())}, f, ensure_ascii=False, indent=2)

    os.makedirs(args.out, exist_ok=True)
    report = os.path.join(args.out, "filmibeat_check.json")
    with open(report, "w", encoding="utf-8") as f:
        json.dump({"generated": today, "matched": len(matches), "unmatched": unmatched}, f, ensure_ascii=False, indent=2)
    print(f"Matched {len(matches)} ({len(more)} from the FilmiBeat listing); not matched {len(unmatched)}. "
          f"Wrote {dubs_file} and {report}")


if __name__ == "__main__":
    main()
