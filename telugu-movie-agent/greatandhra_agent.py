"""Find Telugu releases that TMDB does not have, using GreatAndhra's movie reviews.

Steps:
  1. Read the review listing pages (movies/reviews/ and its /page/N/ pages).
  2. Open each review and read the film title, the review score (out of 5)
     and the release date.
  3. Skip films released more than 180 days ago, films already on the website,
     and films TMDB already has (the normal TMDB pipeline covers those).
  4. Write the rest to telugu_dubs/auto_films.json. agent.py adds them to the website.

Uses only the Python standard library. Needs TMDB_API_KEY for step 3.
Run:  python -I greatandhra_agent.py --out reports [--pages 3]
"""
import argparse
import difflib
import html
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
LISTING = "https://www.greatandhra.com/movies/reviews/"
UA = "Mozilla/5.0 (compatible; telugu-movie-list/1.0)"
TMDB = "https://api.themoviedb.org/3"
SITE_DATA = os.path.join(HERE, "..", "data", "telugu-movies.json")
AUTO_FILE = os.path.join(HERE, "telugu_dubs", "auto_films.json")
MAX_AGE_DAYS = 180
SIMILAR = 0.88  # title similarity above which two names are the same film


def fetch(url: str) -> str | None:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.read().decode("utf-8", errors="replace")
    except Exception as e:  # network errors: skip this page, keep going
        print(f"  could not fetch {url}: {type(e).__name__}")
        return None


def norm(title: str) -> str:
    return re.sub(r"[^a-z0-9]", "", title.lower().replace("&", "and"))


def same_film(a: str, b: str, da: str = "", db: str = "") -> bool:
    """Same film? Same name (close enough), one name is the other plus a subtitle,
    or a different-language name with the same release date (e.g. Jana Nayakudu / Jana Nayagan)."""
    na, nb = norm(a), norm(b)
    if not na or not nb:
        return False
    if na == nb or difflib.SequenceMatcher(None, na, nb).ratio() >= SIMILAR:
        return True
    short, long_ = sorted((na, nb), key=len)
    if len(short) >= 8 and long_.startswith(short):
        return True
    if da and db and abs((date.fromisoformat(da) - date.fromisoformat(db)).days) <= 2:
        first = lambda t: re.sub(r"[^a-z]", "", re.split(r"[\s:,-]+", t.lower())[0])
        if difflib.SequenceMatcher(None, na, nb).ratio() >= 0.6 or (len(first(a)) >= 4 and first(a) == first(b)):
            return True
    return False


def strip_language_tag(title: str) -> str:
    return re.sub(r"\s*\((Telugu|Tamil|Hindi|Malayalam|Kannada)\)\s*$", "", title, flags=re.I)


def clean_title(raw: str) -> str:
    t = html.unescape(raw).replace("\ufffd", "\x00")
    t = re.sub(r"\s\x00\s", " - ", t)  # "O.M � Operation Mole" -> "O.M - Operation Mole"
    t = t.strip(" \x00\"'")
    return strip_language_tag(t.replace("\x00", "'").strip())


def listing_review_urls(pages: int) -> list[str]:
    urls = []
    for n in range(1, pages + 1):
        page = LISTING if n == 1 else f"{LISTING}page/{n}/"
        text = fetch(page)
        if not text:
            continue
        for u in re.findall(r'href="(https://www\.greatandhra\.com/movies/reviews/[^"?#]+/)"', text):
            if "/page/" not in u and u != LISTING and u not in urls:
                urls.append(u)
    return urls


def parse_review(text: str) -> dict | None:
    flat = html.unescape(re.sub(r"<[^>]+>", "\n", re.sub(r"<script.*?</script>|<style.*?</style>", "", text, flags=re.S)))
    lines = [x.strip() for x in flat.split("\n") if x.strip()]
    body = " ".join(lines)
    m = re.search(r"(?:Movie|Film):\s*(.+?)\s+Rating:\s*([0-9.]+)\s*/\s*5", body)
    if not m:
        return None
    d = re.search(r"Release Date:\s*([A-Za-z]+ \d{1,2}, \d{4})", body)
    if not d:
        return None
    try:
        released = datetime.strptime(d.group(1), "%B %d, %Y").date()
    except ValueError:
        return None
    title = clean_title(m.group(1))
    return {"title": title, "score": float(m.group(2)), "release_date": released.isoformat()}


def tmdb_has(key: str, title: str, year: int) -> bool:
    """True if TMDB has a film with this name (any year within one of the release year)."""
    for params in ({"query": title, "year": year}, {"query": title}):
        q = urllib.parse.urlencode({**params, "api_key": key, "region": "IN"})
        try:
            with urllib.request.urlopen(f"{TMDB}/search/movie?{q}", timeout=30) as resp:
                results = json.loads(resp.read().decode("utf-8")).get("results", [])
        except Exception:
            return True  # if TMDB is unreachable, do not add anything this run
        for r in results:
            ry = (r.get("release_date") or "0000")[:4]
            if ry.isdigit() and abs(int(ry) - year) > 1:
                continue
            if same_film(title, r.get("title", "")) or same_film(title, r.get("original_title", "")):
                return True
        time.sleep(0.25)
    return False


def load(path: str, default):
    if not os.path.exists(path):
        return default
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def main():
    ap = argparse.ArgumentParser(description="Find Telugu releases missing from TMDB, from GreatAndhra reviews.")
    ap.add_argument("--pages", type=int, default=3, help="Listing pages to read (default 3)")
    ap.add_argument("--out", default="reports", help="Folder for the run log")
    args = ap.parse_args()

    key = os.environ.get("TMDB_API_KEY")
    if not key:
        sys.exit("Set TMDB_API_KEY first.")

    today = date.today()
    cutoff = today - timedelta(days=MAX_AGE_DAYS)
    site = load(SITE_DATA, {"movies": []})
    site_films = [(m.get("title", ""), (m.get("release_date") or "")) for m in site.get("movies", [])]
    known = {}  # rebuilt on every run, so entries that now match the site or TMDB drop out

    urls = listing_review_urls(args.pages)
    print(f"Review pages found: {len(urls)}")

    added, checked = [], 0
    for url in urls:
        text = fetch(url)
        time.sleep(0.5)
        if not text:
            continue
        info = parse_review(text)
        if not info:
            continue
        rel = date.fromisoformat(info["release_date"])
        if rel < cutoff or rel > today + timedelta(days=60):
            continue
        checked += 1
        if any(same_film(info["title"], t, info["release_date"], d) for t, d in site_films):
            continue
        if tmdb_has(key, info["title"], rel.year):
            continue
        entry = {"title": info["title"], "release_date": info["release_date"], "score": info["score"],
                 "review_url": url, "found": today.isoformat()}
        if norm(info["title"]) in known:
            continue
        known[norm(info["title"])] = entry
        added.append(entry)

    films = sorted(known.values(), key=lambda f: f["release_date"], reverse=True)
    out = {"_about": "Telugu releases missing from TMDB, found automatically from GreatAndhra reviews "
                     "(written by greatandhra_agent.py). Score is out of 5. agent.py adds these to the website.",
           "films": films}
    os.makedirs(os.path.dirname(AUTO_FILE), exist_ok=True)
    with open(AUTO_FILE, "w", encoding="utf-8", newline="\n") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
        f.write("\n")

    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "auto_added.log"), "a", encoding="utf-8") as f:
        for e in added:
            f.write(f"{today.isoformat()} ADDED {e['title']} ({e['release_date']}) score {e['score']}/5 {e['review_url']}\n")

    print(f"Recent reviews checked: {checked}. New films added: {len(added)}. Total auto films: {len(films)}.")
    for e in added:
        print(f"  + {e['title']} ({e['release_date']}) score {e['score']}/5")


if __name__ == "__main__":
    main()
