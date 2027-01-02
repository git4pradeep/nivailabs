# Rating plan (Telugu movies)

Goal: every released film gets a rating from the most trustworthy source available, and the page always says where it came from.

## Scale
- Review sites give scores out of 5. Convert to out of 10 by doubling.
- IMDb and TMDB are already out of 10.

## Order of sources (stop at the first group that has any score)

1. **Group 1, Telugu sites: GreatAndhra, Tupaki, 123Telugu, Letterboxd.** Letterboxd scores are averages of user ratings (out of 5), not critic reviews. They are counted like the others.
   If any of them has a score, average those scores, double them to out of 10, and stop. A missing site is simply skipped.
   Example: only 123Telugu has a score, 3/5, so the rating is 6.0 and the search ends there.
    - Two or three sites have scores: average the ones present.

   - No site has a score: go to step 2.

2. **Group 2, other Telugu sites: IdleBrain, M9, Gulte, The Hans India.** Only if group 1 has no score.
   Same rule: average what is there, double, stop.

3. **Original-language sites,** for dubbed films only, and only if groups 1 and 2 are both empty.
   - Hindi: Bollywood Hungama (score out of 5).
   - Tamil: Behindwoods (score out of 5). 2026 coverage not yet confirmed.

4. **Web search** for a review, only if steps 1 to 3 gave nothing. A result counts only if it names the film and is a review. Its URL is recorded.

5. **IMDb,** last resort. Shown as it is, not reduced, marked "IMDb only".

## Title matching
- Review sites often drop extra words at the end of a title. Example: GreatAndhra and Tupaki call 'Aadarsha Kutumbam House No 47' just 'Aadarsha Kutumbam'.
- When a full-title search finds no review, search again with the shortened title.
- Accept a match only when the release date and the director or main cast agree. Record the score under our full title.

## Changes to the plan, and why

- **IMDb-only scores are adjusted by vote count (set by the user, 2027-01-02).** For a released film with no review score and no TMDB average: fewer than 100 IMDb votes, rating = IMDb x 1/2; 100 to 999 votes, IMDb x 2/3; 1000 or more, IMDb x 3/4. Shown as "IMDb only (adjusted ...)" with the vote count. This replaces the earlier rule of showing the raw IMDb score.
- **A review score is final.** Once group 1 or group 2 has a score, the rating is that average and no further step runs. A review-site score counts as confirmed, so the two-source recheck does not flag it.
- **IMDb-only films are never Recommended.** A rating of 6 or more from IMDb or TMDB alone is flagged for recheck and stays out of Recommended until a review-site score (or a checked override) is added. Decided by the user, 2026-12-24.
- **Keep the source and the link for every score.** Each rating in the data says which sites it came from, with the URL. A reader can then check it.
- **Manual checks override the automatic steps.** rating_overrides.json wins and is labelled "manually confirmed".
- **Search results only count if they name the film.** Same title and year, and a review, not a list or news page.
- **Freeze after 14 days.** Re-check scores for two weeks after release, when reviews are coming in. After that, keep the rating unless a new review appears.
- **Log each step.** The run log shows which step gave each rating, and lists films that reached step 5.

## Output for each film
- rating (out of 10)
- rating_source (for example "Reviews: GreatAndhra, Tupaki, 123Telugu" or "IMDb only")
- sources with URLs
- recheck flag (true when a score of 6 or more has fewer than 2 sources)

## Step 3 sites (checked 2026-12-24)
- Hindi: Bollywood Hungama. Review pages show a score out of 5 (e.g. 3.5/5). Use it.
- Tamil: Behindwoods. Review pages show a score out of 5 (e.g. Yaathisai 2.75/5.0). Caveat: the review listing looked old and the /tamil-movies/ section returned 403, so it is not yet confirmed to carry 2026 reviews. Cinema Express and Times of India could not be read.
- Hindustan Times and Filmfare could not be read, so they are not used.

## Open questions
- Decided: step 3 uses Bollywood Hungama (Hindi) and Behindwoods (Tamil). Behindwoods' 2026 coverage still needs confirming.
- Decided: step 4 (web search) runs only for films that reach step 4.










