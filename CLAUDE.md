# Working on Harvest Watch with Claude

Two people make changes here, each with their own Claude account. Their Claude
sessions can't see each other. GitHub is the one place both can see: the
branches, pull requests and issues. These rules keep the two from stepping on
each other. Follow them in every session, whoever you're working with.

## Before starting

1. Fetch `main` and start your branch from it.
2. List the open pull requests and open issues (`gh api repos/sailingharvestmoon/HarvestWatch/pulls`
   and `.../issues?state=open`). Read what each open pull request changes.
3. If one touches the same files or the same feature as the task, tell the
   person before you start: what it changes, who asked for it, and whether it's
   still in progress. Let them decide whether to wait, build on it, or go ahead.
4. Open a GitHub issue for the task, or comment on the existing one, so the
   other person's Claude can see it's being worked on. Close it when the
   change is merged, or if it's dropped.

`netlify/index.html` is almost the whole app in one file, so two changes to
the app often touch the same file. Same file is fine; the same lines or the
same feature is what needs a word first.

## Making the change

- Never push straight to `main`. Every change goes through a pull request.
- In the pull request say who asked for it, what changes, and how it was
  tested. Link the issue (`Closes #n`).
- Don't use `Publish Changes.command` (it commits and pushes straight to
  `main`). If the person mentions using it, remind them it skips the pull
  request and the other person's work may not be in their copy.

## Before merging

1. Merge only when the person asks you to.
2. Bring in the latest `main` (fetch and merge it into the branch), re-test,
   and resolve any conflicts. Keep both people's changes. If the two pull in
   opposite directions (the same button or setting changed two ways), stop and
   ask rather than pick one.
3. If another open pull request changes the same area, ask before merging.
4. After merging, wait for Cloudflare's builds of `main` to pass. Then tell the
   person what went live and when: the app and workers in about a minute, the
   Pi within 5 minutes.

## Checks on a pull request

- **Workers Builds** (three Cloudflare checks) always fail on `claude/`
  branches, even for pull requests that don't touch the workers. They pass on
  `main`'s merge commits, and those are the ones that matter.
- **netlify/... deploy-preview** comes from an old Netlify site that's no longer
  used. Ignore it; Cloudflare serves the app.

## How the project fits together

- `netlify/` is the app (the folder keeps its old name). Cloudflare Workers
  Builds deploys it from `main` (`netlify/wrangler.toml`, static files, no
  build step).
- `cloudflare-weather/` and `cloudflare-worker/` are the two Cloudflare
  workers: weather and forecasts, and the cloud anchor watcher. They deploy
  from `main` the same way.
- `pi/` is the boat's Raspberry Pi. It installs whatever is on `main` within 5
  minutes, so a merge goes live on the boat with no one aboard to check.
  Python: compile-check every changed file and test with fakes before merging.
- Firestore (`harvest-moon-watch`) can be read by anyone. Never put a secret in
  it, in the repo, or in a script. The ntfy and Pushover keys live only in
  `/etc/harvest-moon/ntfy.env` on the Pi.
- There's no test suite. Test app changes in the pre-installed headless
  browser against a mocked Firestore, at a phone-sized viewport with touch.
  Test worker changes with fake fetch replies.
- In cloud sessions only `gh api` (GitHub's REST API) works, not `gh pr` or
  `gh issue`.

## House style

- Call the boat "the boat" or "it", never "her" or "she".
- Colours: sailing green (`#2c8a5c`), motoring orange (`#e08a2c`), as on
  the polar timeline and the logbook.
- A gust is the highest single reading of true wind, as NOAA defines it, not
  an average. The gust *alarm* is the exception: it uses a 5-second median so
  one stray reading can't wake anyone.

## Per account

Scheduled tasks run under whoever created them (for example the twice-daily
filing of the widget's hours and notes, `tools/inbox/FILING.md`). Each Claude
remembers only its own conversations, so write down anything the other person
needs in the issue or the pull request.
