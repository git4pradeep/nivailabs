# Rating plan (Telugu movies)

Goal: every released film gets a rating from the most trustworthy source available, and the page always says where it came from.

## Scale
- Review sites give scores out of 5. Convert to out of 10 by doubling.
- IMDb and TMDB are already out of 10.

## Order of sources (stop at the first step that gives a rating)

1. **Telugu review sites: GreatAndhra, Tupaki, 123Telugu.**
   Take every score found and average them, then double to out of 10.
   Stop here if at least 2 sites have a score.

2. **Other Telugu review sites: IdleBrain, Gulte, M9, The Hans India.**
   Add their scores to step 1 and average again.
   Stop here if at least 2 sites in total have a score.

3. **Original-language review sites** (only for dubbed films, e.g. Tamil or Hindi films with a Telugu dub).
   Use sites in the original language (for example Tamil or Hindi review sites). Average with what we have.

4. **Search for a review.**
   Search the web for "<title> review rating", and use only pages that a search returns and that name the film. Record the page URL. Never take a number from a page that is not about this film.

5. **IMDb (last resort).**
   Use the IMDb score as it is, out of 10. Do not lower it.
   Mark the film "IMDb only" so readers can see it has one source.

## Changes to the plan, and why

- **Do not reduce the IMDb score.** A fixed cut (for example minus 0.5) is an invented number. It would look like a rating from a site when it is not. Show the real IMDb score, marked "IMDb only".
- **One source is never enough for Recommended.** Any score of 6 or more needs 2 independent sources (the recheck rule already does this). IMDb-only films are shown but not Recommended.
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
- Which original-language sites should be used for step 3 (Tamil, Hindi, others)?
- Should step 4 search be allowed to run on every film, or only on films that reached step 4 (to limit how many searches we make)?



