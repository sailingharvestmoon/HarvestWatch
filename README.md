# DataHub — Harvest Moon boat systems

Everything that gets boat data (Vesper NMEA, weather, tides, AIS) off the boat,
watches the anchor, and shows it on the phone and the e-ink frame.

All parts talk through one Firebase project: `harvest-moon-watch`, vessel `harvest-moon`.
Design rationale and the "why" behind the alarms: `docs/design-notes.md`.

---

## Folder layout

```
Michael DataHub Files/
├── README.md               ← this file
├── pi/                     ← everything that runs ON THE RASPBERRY PI
│   ├── home/harvestmoon/   ←   mirrors the Pi's home folder exactly
│   └── etc/                ←   mirrors the Pi's system folders (/etc/...)
├── netlify/                ← the Harvest Watch app (Cloudflare serves it; the folder name is from before)
├── cloudflare-worker/      ← the cloud backup watcher (paste into Cloudflare)
├── firebase/               ← Firestore security rules (paste into Firebase console)
├── wix/                    ← "conditions aboard" widget for the Wix site
├── docs/                   ← design notes, screenshots
├── data/                   ← data pulled off the Pi (polar logs) — not code
└── archive/                ← old versions, backups, full Pi snapshots. Nothing here is live.
```

**Rule of thumb:** a file's path under `pi/` IS its path on the Pi.
`pi/home/harvestmoon/sensors/guard.py` goes to `/home/harvestmoon/sensors/guard.py`.

---

## The Pi (hostname `inkyframe`, user `harvestmoon`)

| File here | Goes on the Pi at | Run by (systemd unit) | After changing it |
|---|---|---|---|
| `pi/home/harvestmoon/sensors/sensors.py` | `/home/harvestmoon/sensors/sensors.py` | `sensors` | `sudo systemctl restart sensors` |
| `pi/home/harvestmoon/sensors/guard.py` | `/home/harvestmoon/sensors/guard.py` | `guard` | `sudo systemctl restart guard` |
| `pi/home/harvestmoon/weather/weather.py` | `/home/harvestmoon/weather/weather.py` | weather unit ⚠ | `sudo systemctl restart <weather unit>` |
| `pi/home/harvestmoon/inky/frame.py` | `/home/harvestmoon/inky/frame.py` ⚠ | frame unit ⚠ (runs as root) | `sudo systemctl restart <frame unit>` |
| `pi/home/harvestmoon/weather/wxgrid.py` | `/home/harvestmoon/weather/wxgrid.py` | `wxgrid` | `sudo systemctl restart wxgrid` |
| `pi/home/harvestmoon/polar/polar_logger.py` | `/home/harvestmoon/polar/polar_logger.py` | `harvest-moon-polar` | `sudo systemctl restart harvest-moon-polar` |
| `pi/home/harvestmoon/polar/polar_build.py` | `/home/harvestmoon/polar/polar_build.py` | run by hand | — |
| `pi/home/harvestmoon/camera/camera.py` | `/home/harvestmoon/camera/camera.py` | `camera` | `sudo systemctl restart camera` |
| `pi/home/harvestmoon/windlog/windlog.py` | `/home/harvestmoon/windlog/windlog.py` | `windlog` | `sudo systemctl restart windlog` |
| `pi/etc/systemd/system/*.service` | `/etc/systemd/system/` | — | `sudo systemctl daemon-reload` then restart that unit |
| `pi/etc/harvest-moon/ntfy.env.example` | template for `/etc/harvest-moon/ntfy.env` (secret, never stored here): ntfy, and the optional Pushover keys for the loud phone alarm | read by `guard` | `sudo systemctl restart guard` |
| `pi/home/harvestmoon/lib/fsauth.py` | `/home/harvestmoon/lib/fsauth.py` | imported by sensors, guard, camera, windlog | restart those four |
| `pi/home/harvestmoon/lib/magvar.py` | `/home/harvestmoon/lib/magvar.py` | imported by sensors, guard, frame (magnetic variation from the World Magnetic Model; the Vesper sends none) | restart those three (the auto-updater won't on its own). Check by hand: `python3 ~/lib/magvar.py 36.95 -76.30` |
| `pi/home/harvestmoon/lib/rulecheck.py` | `/home/harvestmoon/lib/rulecheck.py` | run by hand (tests the database rules) | — |
| `pi/etc/harvest-moon/firebase.env.example` | template for `/etc/harvest-moon/firebase.env` (secret, never stored here; `root:harvestmoon`, `chmod 640`) | read by `fsauth.py` | restart sensors, guard, camera |

What each service does:

- **sensors** — reads the Vesper (192.168.1.167:39150) and posts wind/depth/temp/speed/heading to `telemetry/`, and GPS + bow position to `vessels/` every 60 s.
- **guard** — the main anchor watcher (every 10 s): drag, swing, wind/gust, lying off the wind, AIS; sends ntfy alerts from the boat; runs the dead-man's-switch offline alert. Also sends the weather worker's pushes (Daily Briefing, forecast warnings) from the boat: it checks `weather/harvest-moon-outbox` every minute (see *Pushes from the weather worker* below). And, if set up, the **loud phone alarm** (below).
- **weather** — NWS forecast/obs, NOAA tides, sun/moon → `weather/` every 30 min; the seven model forecasts (ECMWF, GFS, UKMO, ICON, NAM, HRRR, AIFS, plus waves) from Open-Meteo → `weather/harvest-moon-forecast` every hour, or within a minute when the app's ↻ Refresh asks.
- **wxgrid** — pulls forecast map grids (~225 points) for the area the app's Maps view is showing, for just the models on screen, and keeps them fresh every 6 h while someone has looked in the last 2 days → `weather/harvest-moon-grid-<model>`. The app asks for a new area via `weather/harvest-moon-gridview` when you pan or zoom off the data. Each new area costs ~225 of Open-Meteo's 10,000 free daily calls per model shown.
- **frame** — drives the e-ink display (photos / dashboard / info screen), mode set from the app's Boat tab. Its side buttons set the boat state for the polar logger: A Sailing, B Motoring, C Anchored, D Redraw (saved in `/var/lib/harvest-moon/boat_state.json`; shown top right on the dashboard). The state can also be set from the app's Instruments tab, and switches itself when the boat moves off or stays put (`polar/boatstate.py`); the newest change wins.
- **harvest-moon-polar** — logs 1 Hz sailing data to `~/polar_logs/` for building polars. Follows the frame's boat state: motoring rows are marked, anchored time isn't logged. Also keeps the **trip distance** shown under SOG on the dashboard (`~/polar/trip.json`, read by the frame): a new trip starts when you leave anchor (Anchored → Sailing or Motoring), time at anchor adds nothing, and GPS wander while stopped is ignored.
- **camera** — at `SNAP_TIMES` in `camera.service` (30 min after sunrise and 30 min before sunset, worked out each day from the boat's position in `vessels/`) gets a still from the Reolink Argus PT Ultra through Neolink and saves it to `camera/harvest-moon` at full quality: the camera's own 4K JPEG untouched when it fits in one Firestore record (1 MiB), otherwise re-saved at full size at the best quality that fits. Optional PTZ preset first (`CAM_PRESET`). The app's **Take a photo now** (Boat tab) writes `requestAt`; the service looks every 30 s and answers with `requestDoneAt`, at most one photo per 10 min and 12 a day on request, to spare the camera battery. The Wix widget's **See live view** writes `liveRequestAt` (and `liveWatchAt` every 30 s while someone watches): the service runs Neolink's MQTT preview through Mosquitto on the Pi, shrinks each still to 1280 px and writes it to `camera/harvest-moon-live` about every 2 s, for up to 5 min a session and 30 min a day (`LIVE_*` in `camera.service`). Live test by hand: tap See live view and run `journalctl -u camera -f`. Test by hand: `python3 ~/camera/camera.py --once` (no sudo). Log: `journalctl -u camera -n 50`.
  Not in this repo: the Neolink program at `~/neolink/neolink_linux_armhf/` (release 0.6.3-rc.2, armhf, from github.com/QuantumEntangledAndy/neolink) and its config `/etc/harvest-moon/neolink.toml` (camera password; chmod 600, owned by harvestmoon). Needs `python3-pil`, and for live view `mosquitto` + `mosquitto-clients` (listens on 127.0.0.1 only).
- **windlog** — records every wind reading the Vesper sends (its own read-only connection), to check the gust the app shows. Keeps `/var/lib/windlog/raw-<day>.csv` (every wind sentence as received, Pi only, gzipped after the day), `seconds-<day>.csv` (a row a second) and `minutes-<day>.csv` (a row a minute: the app's gust against the Vesper's highest single reading in the same hour, with a check column). Sends the minute and second rows up to `windlog/harvest-moon-<day>-<hour>` for the app's **Wind log** page (Instruments → Gust), and deletes everything older than 30 days, here and in the database. Changes nothing the other programs do; stops writing the raw file if the disk gets under 500 MB free.

Files the programs create on the Pi (don't copy these over): `~/sensors/tide_stations.json`,
`~/weather/tide_stations.json`, `~/weather/pressure_log.json`, `~/polar_logs/*.csv`, `~/polar/trip.json`, `/var/lib/windlog/`.

**Adding a new program to the Pi:** the updater copies files with `install -D`, which makes any folder that doesn't exist yet owned by root. A program running as `harvestmoon` can read its own new folder but can't write in it. If it needs to save files, give its service `StateDirectory=<name>` (systemd makes `/var/lib/<name>` and gives it to the service's user) and write there. That's how `windlog` does it.

Third-party, not ours: `~/inky/` and `~/Pimoroni/` are the Pimoroni Inky display library and installer.
The slideshow photos live on the Pi at `~/inky/examples/7color/slideshow_photos/` (a copy is in the 9/23 snapshot).

### Deploying a change to the Pi (from the Mac's Terminal, not from inside SSH)

```bash
cd ~/Documents/"Michael DataHub Files"/pi/home/harvestmoon
scp sensors/guard.py harvestmoon@inkyframe.local:/home/harvestmoon/sensors/
ssh harvestmoon@inkyframe.local 'sudo systemctl restart guard'
```

### ⚠ Gaps — not yet captured from the Pi

The 9/23 copy was of the home folder only, so a few things that live in `/etc` are missing:

1. **The frame and weather unit files** (names unknown). On the Pi, run
   `grep -l harvestmoon /etc/systemd/system/*.service` then `systemctl cat <each name>` and save them into `pi/etc/systemd/system/`.
2. **Which `frame.py` is live.** The Pi has two identical copies, `~/inky/frame.py` and `~/sensors/frame.py`. The frame unit file's `ExecStart` line settles it; retire the other.

---

## The Harvest Watch app (Cloudflare)

Cloudflare Workers Builds deploys the `netlify/` folder on every push to `main` (`netlify/wrangler.toml`:
static assets, no build step) — about a minute. Netlify is no longer used; if the old Netlify site still
exists, delete it in Netlify's dashboard so pushes don't build there too. The folder keeps its old name
because Cloudflare's build settings point at it.

`index.html` **is the app** — one page with five tabs:

| Tab | What it does |
|---|---|
| Anchor | map, drag circle, swing track, AIS targets; set / adjust / end the anchor watch |
| Instruments | wind rose, wind, depth, temp, speed, heading, scope, tide; peak gust over the last hour is the highest single reading of true wind (NOAA's maximum instantaneous wind, lone sensor spikes dropped), as on the cabin display and in the logbook (the gust *alarm* still uses a 5-second median) |
| Alerts | every alert (Off / Ready / Active / Snoozed / Triggered), snooze, watcher health |
| Instruments | also the Sailing / Motoring / Anchored switch (for the polar, logbook and cabin display) |
| Weather | Dashboard, Daily Briefing, forecast Tables (6 models, with each model's run time), Graphs, **Maps** (wind / gust / CAPE / rain / cloud / isobars / temp / waves / currents / sea temp per model, split-screen compare, observations, lightning, Bahamas radar), Fronts, Passage planning and routing, Marine forecast (NWS zones and the Bahamas Department of Meteorology), Validation |
| Boat | **logbook** (below), polar (learned from the logs; check the data day by day and mark what was sailing or motoring), deck camera, cabin display mode, boat setup, phone settings, backup GPS |

**The logbook** (Boat tab → Open the logbook) is every voyage in one list, so nothing needs logging in SailTies any more:

- **Harvest Moon's own trips**, logged under its model, Island Packet 380, and written by the Pi by itself (`pi/home/harvestmoon/polar/logbook.py` → `logbook/harvest-moon`, tracks in `logtrack/`), from 29 Nov 2026.
- **The SailTies history**, 78 voyages from Aug 2025 to 27 Nov 2026 (Island Packet 380 — Harvest Moon itself — Dufour 44.3, J80 and Beneteau 331): `netlify/logbook-sailties.json`, from the SailTies resume export of 4 Dec 2026. Distances, times, night hours, roles and sign-offs are SailTies' figures. The export has no tracks, so each voyage's start and finish (`a`, `b`) were placed from their names by hand and are only roughly right; fix any in that file.
- **Other boats, by hand**, and any change to a voyage (name, boat, role, crew, notes, hidden): ＋ Add / Edit, saved to `logbook/harvest-moon-edits` (needs the phone signed in).

**Sailing or motoring, put right in one place.** The switch (cabin display buttons, the app, the engine's rpm) is only the first word. The polar's timeline (Boat → polar → Check the data → a day, or a trip's *Sailing or motoring, minute by minute*) shows every minute as sailing or motoring: the switch's call, motoring the Pi found in the data (pointing too high, or faster than the boat can sail in that wind), and any stretch you mark there as **Motoring** or **Sailing**. The easier way is the trip's own map: on a trip page tap **✎ Mark sailing or motoring on the map**, tap the route where the boat started or stopped motoring (‹ › nudge it along the track), then *From here to the end*, *From the start to here*, or tap a second point for the stretch between; **Save**. It writes the same marks as the timeline, and the timeline has the day's route on a map too, showing the stretch picked. The polar and the logbook both follow it: after each rebuild the Pi moves each trip's time between sailing and motoring and recolours its track (`polar_build.py --drive` → `polar_drive.json` → `logbook.py`). The trip page says when that has happened and what the switch had; the files on the Pi stay as logged, so undoing a mark puts it back. **Cut out** and switching a day off are for the polar only (bad data, a dinghy in tow) and don't change sailing or motoring.

Search (places, boats, crew, notes), filters (year, boat, waters, role, 60+ nm passages, overnight, source), a miles-by-month chart (tap a month to see only it), a map of every voyage, and a résumé like SailTies' (experience, boats, countries, the five qualifying passages). Export the filtered list as CSV; each of the boat's own trips as GPX.
A SailTies voyage on a day the boat also logged itself (same day, similar distance) is left out so nothing counts twice. Night hours for the boat's own trips are worked out in the app (sun below the horizon while under way). The waters each voyage is put in come from boxes in `LB_AREAS` in `index.html`: add one when the boat sails somewhere new.

`watch.html`, `instruments.html`, `frame.html` are one-line redirects so old bookmarks still work.
The previous separate pages are in `archive/netlify-v1-2026-09-23/`.

The app stores nothing on the phone — settings, track and forecasts all live in Firestore.

On the iPhone: open the site in Safari → Share → **Add to Home Screen** for a full-screen app icon.

## Pre-built weather maps (GitHub Actions → GitHub Pages)

`tools/wxmaps/build_maps.py` runs on GitHub (`.github/workflows/wxmaps.yml`): every hour it checks
whether any model has a newer run than the published maps (`--check`, a minute or so) and builds only
then — GitHub drops or delays many scheduled runs, so asking often keeps the maps fresh.
It pulls the latest GFS, ECMWF (0.1°), AIFS, HRRR and GFS-Wave runs straight from NOAA's and ECMWF's
open-data buckets, UKMO (global 10 km) from the Met Office's open data on AWS, and ICON (global 13 km)
from DWD's opendata.dwd.de. It cuts out 5–52°N, 100–40°W, and publishes small PNGs per variable per
step to **https://sailingharvestmoon.github.io/HarvestWatch/**. The app's Maps view loads those first,
so panning is instant. NAM was dropped when NOAA stopped publishing new runs (3 Nov 2026).
To test a change on a branch: GitHub → Actions → Build weather maps → Run workflow, pick the branch,
and optionally name models (e.g. `icon ukmo`). Only a full build of `main` is published; anything
else is a test, kept for a day as the run's `maps-test` artifact. Close in, the maps' coastlines come from
OpenStreetMap (`netlify/coast/`, built once by `tools/wxmaps/make_coast.py`).
It also builds the **Fronts** view: WPC's surface analyses and day 0–7 forecast charts (`fronts.py`). Run it by hand: GitHub → Actions → Build weather maps → Run workflow.

## Offline weather (`netlify/sw.js`)

**Save for offline** (bottom of the app's Weather tab) keeps the latest weather on the phone for passages with the internet off:
the app itself, every pre-built map (all models, waves, currents), "Now" and the forecast table, NOAA's fronts charts (with the
times they had when saved), and the passage router's land and depth data. The card shows the size once saved.
With no internet, `sw.js` answers those requests from the saved copy, the Weather tab shows a "No internet"
banner, the maps' time line says "offline copy", and the coastline is drawn from `land.png` because chart tiles can't load.
Online, everything is live as before. `sw.js` never touches the anchor watch, alarms, telemetry, sign-in or any write.
This is the one exception (Nov 2026) to "nothing stored on the phone": forecast files only, saved only when asked.
On iPhone, open the app from its Home Screen icon, or Safari may clear the copy after a week without use.

## Cloudflare weather worker (`cloudflare-weather/`)

`weather-worker.js` (worker name `harvest-weather`) does all the weather that used to run on the Pi, off the boat:
the "Now" summary + tides + sun/moon every 30 min → `weather/harvest-moon`, and the 7-model forecast table hourly
(or within a minute of the app's ↻ Refresh) → `weather/harvest-moon-forecast`. It uses the boat's last known
position, so it keeps working with the boat shut down. Deployed by Cloudflare Workers Builds from this repo
(root directory `cloudflare-weather`). Check it: `https://harvest-weather.<your-subdomain>.workers.dev/`.
Kept separate from the anchor watcher so weather can never slow an alarm.
Outside NWS land (the Bahamas, the Caribbean, well offshore: anywhere NWS's nearest town is more than 60 km from the boat, `NWS_MAX_KM`), the "Now" summary and 3-day forecast come from Open-Meteo at the boat, and the place name from OpenStreetMap (Nominatim, asked again only after the boat moves 5 nm; position shown if it has no name). Tides stay NOAA, which still covers some Bahamas stations (e.g. Pelican Harbor, Abaco).
Secrets (Cloudflare dashboard → the worker → Settings → Variables and Secrets, type **Secret**): `FB_EMAIL`, `FB_PASSWORD`
— the boat systems Firebase login, so its writes pass the locked database rules. `NTFY_TOPIC`, `NTFY_TOKEN` — for
its backup sends (below).

**Pushes from the weather worker.** The Daily Briefing and the forecast warnings are worked out here, but **sent
from the boat**: ntfy limits messages per internet address, and Cloudflare's addresses are shared with thousands of
strangers, so ntfy often refused them ("daily message quota reached", 429), the way it used to refuse the anchor
alarms. The worker queues each push in `weather/harvest-moon-outbox`; `guard` on the Pi sends it from the boat's
address and retries (2, 4, 6 … then every 10 min) until it expires: the briefing 4 h after it's queued, a warning
when the event starts (12 h at most). The worker sends one itself only as a backup: at once if the Pi's sender has
gone quiet (`guardRelayAt` in `health/harvest-moon` more than 5 min old: guard stopped, Pi off, no internet
aboard), or if the boat hasn't got it out within 15 min. The briefing is queued at the hour set in the app; if the
briefing is more than 6 h old (the forecast failing) it waits for a fresh one, up to 4 h past the hour. What
happened to the last one shows in the app: Alerts → Daily briefing / Forecast warnings ("Sent 2h ago from the boat",
"Still trying, last try 3m ago: ntfy -> 429 …"). Test: `?run=briefing` queues today's briefing as a test push
(expires in an hour); `?run=outbox` runs the backup check now.

**Data feed:** `https://harvest-weather.<your-subdomain>.workers.dev/data` returns everything the app knows as one
plain JSON document — position, instruments, weather/tides/sun/moon, the 7-model forecast, anchor watch, AIS, swing
track, watcher health and settings — each section with `at` / `ageMin`. Public, read-only, CORS-open.
`?only=position,instruments,weather` picks sections (also `forecast`, `anchorWatch`, `ais`, `track`, `health`, `settings`); `?pretty=1` indents it.

## Loud phone alarm (Pushover)

An ntfy push on an iPhone is one short sound: easy to sleep through, and the silent switch or a Focus mutes it.
`guard` can also send anchor drag (and, if ticked in the app, AIS, wind and gusts, a big swing, lying off the wind)
through **Pushover** as an *emergency*: an iPhone Critical Alert that sounds through the silent switch and Do Not
Disturb, again every 30 s (app: *Sound again every*) until someone taps Acknowledge, for up to an hour (*Keep sounding
for up to*). The ntfy pushes still go out as before.

- One loud alarm per kind at a time. After an acknowledgement, a drag that is still going on sounds again with the
  next "STILL DRAGGING" (every `renotifyMin`, 10 min), no sooner than 10 min after the acknowledgement.
- It stops on the phone by itself (cancelled through Pushover) when the boat is back inside, the alarm clears, the
  watch is snoozed or ended. A failed send is tried again every 30 s while the alarm lasts (up to 15 min).
- It runs on its own thread in `guard`, so Pushover can never hold up the 10-second anchor check. Its state goes out
  with the heartbeat (`guardLoud` in `health/harvest-moon`) and shows in the app: Alerts → Loud phone alarm ("Ready: 2
  devices…", "sounding since…", "acknowledged 4m ago on …", "not set up on the boat…").
- The keys stay on the Pi, never in Firestore (which anyone can read).

**Setting it up:** install Pushover on the iPhone(s) (30-day free trial, then a one-off purchase; both phones can sign
in to one account), turn on **Critical Alerts** in its settings. On pushover.net copy *Your User Key* and *Create an
Application* (Harvest Moon) for an *API Token*. On the Pi, add to `/etc/harvest-moon/ntfy.env`:

    PUSHOVER_TOKEN=a...
    PUSHOVER_USER=u...

then `sudo systemctl restart guard`. In the app: Alerts → Loud phone alarm → switch on, Save, **Send a test alarm**
(a 5-minute test, with the phone on silent). `PUSHOVER_SOUND` picks the sound (default `persistent`, a long one).

## Cloudflare worker

`cloudflare-worker/anchor-watcher-worker.js` → Cloudflare dashboard → the worker → Edit code → paste → Deploy.
Runs every minute: boat-gone-dark, scope, depth, daily all-clear, track recording, backup drag alarm.
Variables (set in Cloudflare, not in the file): `PROJECT_ID`, `VESSEL_ID`, `NTFY_TOPIC`, `NTFY_TOKEN`,
and the secrets `FB_EMAIL`, `FB_PASSWORD` (the boat systems Firebase login, so its writes pass the locked database rules).

⚠ This is the 9/7 evening version (records the swing track at the bow). An earlier same-day version
(records at the GPS) is in `archive/cloudflare-worker-older/`. Confirm which one is actually deployed.

## Firebase

`firebase/firestore-rules.txt` → Firebase console → Firestore → Rules → paste → Publish. It is always the rules that are live.

**Who can write.** Anyone may *read* everything (the boat's position is public on purpose). Only two Firebase logins
(Firebase → Authentication → Users) may *write*: **boat systems** — the Pi (`/etc/harvest-moon/firebase.env`, used by
`lib/fsauth.py`) and both Cloudflare workers (secrets `FB_EMAIL` / `FB_PASSWORD`) — and the **app's shared login**,
signed in once per phone (Boat tab → Sign-in; the phone keeps only the sign-in pass, `hwAuth`). The one public write:
anyone may set `requestAt` / `liveRequestAt` / `liveWatchAt` on `camera/harvest-moon` (the Wix widget's buttons).

- Locked Oct 9, 2026. `firestore-rules-ROLLBACK.txt` — the open rules from before the lock: paste it to undo
  everything in 30 seconds.
- `authcheck/` — each program writes `authcheck/<name>` after signing in (`pi-sensors`, `pi-guard`, `pi-camera`,
  `cloud-anchor`, `cloud-weather`, `app`); only a signed-in writer can, so fresh times there prove sign-in works.
- `rulecheck/` — scratch area for `lib/rulecheck.py`, which tested the locked logic before the lock went live.
  `rulecheck.py --status` still works any time; the full test needs the check-stage rules (git history, commit 9d0d693).

| Collection | Written by | Holds |
|---|---|---|
| `vessels/` | sensors | GPS + bow position |
| `telemetry/` | sensors | wind, depth, temp, speed, heading |
| `weather/` | weather, wxgrid, app, guard | forecast, tides, sun/moon; `harvest-moon-forecast` = model table; `harvest-moon-grid-*` = map grids; `harvest-moon-places` = saved forecast locations and the one in use; `harvest-moon-gridview` = the map area the app wants; `harvest-moon-outbox` = pushes waiting to go out (`msgs` and `cloud` by the weather worker, `boat` by guard) |
| `alarms/` | Harvest Watch | anchor, radius, every alert setting, snooze, app preferences (`ui*`, `fc*`) |
| `state/` | worker + guard | shared alert latches |
| `tracks/` | worker | swing track |
| `health/` | worker + guard | heartbeats, push results, ntfy quota |
| `ais/` | guard | nearby AIS targets |
| `modes/` | Harvest Watch (Boat tab) | e-ink display mode |
| `logbook/`, `logtrack/` | `logbook.py` (Pi) + Harvest Watch | `logbook/harvest-moon`: every trip's figures; `logtrack/harvest-moon-<id>`: one trip's track; `logbook/harvest-moon-edits`: voyages added by hand and changes to any voyage (the app) |
| `authcheck/`, `rulecheck/` | every signed-in program / `rulecheck.py` | sign-in proofs and rule tests (see above) |
| `camera/` | camera + app + Wix widget | `harvest-moon`: latest deck photo (`image` bytes, `takenAt`, battery, `lastError`), the app's `requestAt` / the Pi's `requestDoneAt`, the widget's `liveRequestAt` / `liveWatchAt` / the Pi's `liveDoneAt` / `liveNote`. `harvest-moon-live`: the current live picture (`frame`, `frameAt`, `state`, `endsAt`) |

## Wix

`wix/wix-conditions-widget.html` → Wix editor → Add → Embed Code → Embed HTML → paste the whole file.

`wix/wix-camera-widget.html` → same way. Shows the latest camera photo, with a **See live view** button: a new picture about every 2 s for up to 5 min (battery limits above).
The Wix password guards the page only; the photo itself is readable by anyone who queries Firestore, like everything else there.

---

## Archive

| Folder | What it is |
|---|---|
| `archive/pi-snapshot-2026-09-23/` | Full copy of the Pi's home folder on 9/23 (includes photos). Untouched. |
| `archive/pi-backup-2026-09-07-v4.0/` (+ `.zip`) | The 9/7 V4.0 backup. |
| `archive/cloudflare-worker-older/` | Superseded worker version. |
| `archive/docs-older/` | July setup notes (sensors only). |
| `archive/netlify-v1-2026-09-23/` | The separate watch / instruments / frame / index pages before Harvest Watch. |
| `archive/retired/` | `transmit.html` (the Pi replaced it), `dashboard.py` and `slideshow.py` (early frame programs `frame.py` replaced). |
