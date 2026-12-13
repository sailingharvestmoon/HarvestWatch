#!/usr/bin/env python3
"""
Harvest Moon logbook - every trip written down by itself
=========================================================
Runs inside polar_logger.py (the one program that hears the Vesper all the
time), so it needs no service of its own. Nothing here can stop the polar
log: every call from the logger is wrapped, and errors are printed once.

A TRIP starts when the boat leaves the spot it was resting at:
  * the frame's state goes from Anchored to Sailing or Motoring, or
  * it is more than START_M from that spot for START_N fixes in a row - so a
    trip is logged even when nobody presses the button.
It ends when:
  * the state is set to Anchored, or
  * it stays within STILL_M of one spot for STOP_S (anchored, moored or
    alongside without a button pressed) - the trip then ends when it got
    there, and the swinging since adds nothing, or
  * the Vesper has been silent for GAP_S - it ends at the last fix.
Trips shorter than MIN_NM (re-anchoring, a long swing) are dropped.

Each trip keeps: start and end time and place, distance, time sailing and
motoring, top speed (30-second average), average speed, top wind (1-minute
average of true wind), strongest gust, average wind and the direction it
came from, most heel, and the track: a point about every 20 s once the boat has
moved 25 m, with speed, wind and sail/motor.

THE GUST is the highest single reading of true wind, as NOAA defines a gust
(the maximum instantaneous wind speed): the logger passes the strongest
reading in each second, not an average. A reading over GUST_MAX_KN, or a lone
spike more than SPIKE_KN above the seconds either side of it, is a sensor
glitch and doesn't count. Trips logged before this (when the gust was the best
5-second average) are worked out again from the polar logs (~/polar_logs, one
row a second) once, at start; "gi" in a trip marks a gust found this way
(-1: no log left to work it out from, so the 5-second figure stays).

SAILING OR MOTORING is first logged from the switch (the frame's buttons, the
app, the engine's rpm). After every polar build the polar data has its say
(polar_build.py --drive -> polar_drive.json): motoring it found (pointing too
high, or too fast to be sailing), and any stretch marked Motoring or Sailing
on the app's polar timeline. Each finished trip's sailing and motoring time
and its track's colours follow that; the switch's own figures are kept as
sail_s0 / motor_s0, and the files here stay as logged, so taking a mark away
in the app puts them back. One place to put it right - the polar timeline -
and both the polar and the logbook follow.

Files, in ~/logbook:
  state.json          the trip under way and the resting spot (every minute)
  trips.json          every finished trip's summary, newest first
  tracks/<id>.jsonl   each trip's full track, one point per line, as logged

For the app (from a background thread, retried until it goes - offshore
there's often no internet for days):
  logbook/<vessel>         {data: JSON {at, current, trips: [summary, ...]}}
  logtrack/<vessel>-<id>   {data: JSON {summary..., track: [[t, lat, lon, sog, tws, twd, m], ...]}}
  (m: 0 sailing, 1 motoring, 2 state not set). Tracks are thinned to at most
  UP_POINTS points for the app; the full ones stay here. Both carry the
  polar data's sailing and motoring, not only the switch's.
"""

import bisect
import calendar
import csv
import glob
import hashlib
import json
import math
import os
import sys
import threading
import time
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
try:
    import fsauth

    def fs_auth():
        return fsauth.headers()
except Exception:
    def fs_auth():
        return {}

PROJECT_ID = os.environ.get("PROJECT_ID", "harvest-moon-watch").strip()
VESSEL_ID = os.environ.get("VESSEL_ID", "harvest-moon").strip()
FS = "https://firestore.googleapis.com/v1/projects/{}/databases/(default)/documents".format(PROJECT_ID)

START_M = 300.0        # this far from the resting spot ...
START_N = 20           # ... for this many fixes running starts a trip
STILL_M = 150.0        # within this of one spot ...
STOP_S = 30 * 60       # ... for this long ends it (when the boat arrived)
GAP_S = 2 * 3600       # Vesper silent this long ends it (at the last fix)
MIN_NM = 0.5           # shorter trips are dropped
STEP_M = 25.0          # breadcrumb step for distance, as the e-ink trip
MIN_KN, MAX_KN = 0.5, 20.0   # steps slower or faster add no distance (swing / glitch)
PT_MIN_S = 20          # a track point at most this often ...
PT_MAX_S = 600         # ... and at least this often while stopped
UP_EVERY_S = 300       # trip under way: upload this often
UP_POINTS = 800        # most points in an uploaded track
KEEP_TRIPS = 400       # summaries in the app's logbook document
M_PER_NM = 1852.0
GUST_MAX_KN = 80.0     # a true wind reading over this is a glitch
SPIKE_KN = 12.0        # ... and so is one this far above the seconds either side


def hav(a, b):
    """Metres between [lat, lon, ...] a and b."""
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371000.0 * math.asin(min(1.0, math.sqrt(h)))


def log(msg):
    print("[logbook] " + msg, file=sys.stderr, flush=True)


def minute_key(t):
    """The polar data's minute, 'YYYY-MM-DDTHH:MM' (UTC)."""
    return time.strftime("%Y-%m-%dT%H:%M", time.gmtime(t))


def save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(obj, fh, separators=(",", ":"))
    os.replace(tmp, path)


class Avg:
    """Means over back-to-back windows of `secs`; add() returns each finished
    window's mean (None otherwise). Thin windows (Vesper dropping out) don't count."""

    def __init__(self, secs, angle=False):
        self.secs, self.angle = secs, angle
        self.t0, self.s, self.c, self.n = None, 0.0, 0.0, 0
        self.last = None

    def add(self, now, v):
        out = None
        if self.t0 is None or now - self.t0 >= self.secs or now < self.t0:
            if self.n >= max(1, self.secs // 3):
                out = (math.degrees(math.atan2(self.s, self.c)) % 360) if self.angle else self.s / self.n
                self.last = out
            elif self.t0 is not None and now - self.t0 > 3 * self.secs:
                self.last = None
            self.t0, self.s, self.c, self.n = now, 0.0, 0.0, 0
        if v is not None:
            if self.angle:
                self.s += math.sin(math.radians(v))
                self.c += math.cos(math.radians(v))
            else:
                self.s += v
            self.n += 1
        return out


class Peak:
    """The strongest gust: the highest single reading, a reading a second
    (None for a second without one). add() returns the reading before this one
    if it counts, else None: one second late, as a lone spike only shows once
    the next second is in. Readings over GUST_MAX_KN don't count, nor one more
    than SPIKE_KN above the readings either side (one side, at a gap)."""

    def __init__(self):
        self.prev = self.cur = None
        self.t = None

    def add(self, now, v):
        if self.t is not None and not (0 < now - self.t <= 3):    # a gap, or the clock went back
            self.prev = self.cur = None
        out, c = None, self.cur
        if c is not None and c <= GUST_MAX_KN:
            nb = [x for x in (self.prev, v) if x is not None]
            if nb and c - max(nb) <= SPIKE_KN:
                out = c
        self.prev, self.cur, self.t = c, v, now
        return out


def new_stats():
    return {"nm": 0.0, "sail_s": 0.0, "motor_s": 0.0, "max_sog": 0.0, "max_tws": 0.0,
            "gust": 0.0, "tws_sum": 0.0, "tws_n": 0, "wx": 0.0, "wy": 0.0, "max_heel": 0.0}


def thin(track, n):
    """Douglas-Peucker down to at most n points (metres, local flat projection)."""
    if len(track) <= n:
        return track
    if len(track) > 4 * n:                    # a long passage: even it out first (keeps sail/motor changes)
        k = len(track) / float(4 * n)
        track = [p for i, p in enumerate(track)
                 if int(i / k) != int((i - 1) / k) or i == len(track) - 1 or p[6] != track[i - 1][6]]
    lat0 = math.radians(track[0][1])
    xy = [(p[2] * 111320.0 * math.cos(lat0), p[1] * 110540.0) for p in track]

    def keep_for(eps):
        keep = [False] * len(xy)
        keep[0] = keep[-1] = True
        stack = [(0, len(xy) - 1)]
        while stack:
            a, b = stack.pop()
            if b - a < 2:
                continue
            ax, ay = xy[a]
            bx, by = xy[b]
            dx, dy = bx - ax, by - ay
            L = math.hypot(dx, dy) or 1e-9
            best, bi = -1.0, -1
            for i in range(a + 1, b):
                px, py = xy[i]
                d = abs(dy * (px - ax) - dx * (py - ay)) / L if L > 1e-6 else math.hypot(px - ax, py - ay)
                if d > best:
                    best, bi = d, i
            if best > eps:
                keep[bi] = True
                stack.append((a, bi))
                stack.append((bi, b))
        return keep

    lo, hi, best = 0.0, 5000.0, None
    for _ in range(14):
        mid = (lo + hi) / 2
        k = keep_for(mid)
        if sum(k) <= n:
            best, hi = k, mid
        else:
            lo = mid
    if best is None:
        step = len(track) / float(n)
        return [track[int(i * step)] for i in range(n - 1)] + [track[-1]]
    return [p for p, k in zip(track, best) if k]


class Logbook:
    def __init__(self, folder="~/logbook", upload=True, on_trip_end=None, on_trip_start=None, drive=None, logs=None):
        self.dir = os.path.expanduser(folder)
        self.tdir = os.path.join(self.dir, "tracks")
        os.makedirs(self.tdir, exist_ok=True)
        self.lock = threading.RLock()
        self.on_trip_end = on_trip_end
        self.on_trip_start = on_trip_start
        self.trip = None
        self.rest = None          # [lat, lon, t] where the boat was resting
        self.rest_in = None       # last time the boat was within STILL_M of it
        self.cand = None          # a new resting spot, if the boat settles somewhere else
        self.away = 0
        self.prev_state = None
        self.seen_t = None        # last fix
        self.pending = {}         # upload key -> generation
        self.gen = 0
        self.saved = 0.0
        self.err_t = 0.0
        self.a_sog, self.a_tws, self.peak = Avg(30), Avg(60), Peak()
        self.a_twd, self.a_heel = Avg(60, angle=True), Avg(10)
        self.trips = []
        try:
            with open(os.path.join(self.dir, "trips.json")) as fh:
                self.trips = json.load(fh)
        except (OSError, ValueError):
            pass
        self._load_state()
        self.drive_path = drive               # polar_drive.json (polar_sync), or None
        self.fix, self.fix_keys = {}, []
        self.load_drive()
        self.upload = upload
        self.next_up, self.backoff, self.last_cur_up = 0.0, 60.0, 0.0
        self.stop = threading.Event()
        if upload:
            threading.Thread(target=self._house, name="logbook", daemon=True).start()
        self.logs = logs
        if logs and any(x.get("t1") and not x.get("gi") for x in self.trips):
            threading.Thread(target=self.regust, args=(logs,), name="logbook-gusts", daemon=True).start()

    # ---- saved state ----------------------------------------------------
    def _load_state(self):
        try:
            with open(os.path.join(self.dir, "state.json")) as fh:
                d = json.load(fh)
        except (OSError, ValueError):
            return
        self.trip = d.get("trip")
        self.rest, self.rest_in, self.cand = d.get("rest"), d.get("rest_in"), d.get("cand")
        self.prev_state, self.seen_t = d.get("prev_state"), d.get("seen_t")
        self.pending = {k: 0 for k in d.get("pending") or []}
        if self.trip:
            log("carrying on with the trip from {}".format(time.strftime("%Y-%m-%d %H:%M", time.localtime(self.trip["t0"]))))

    def _save(self, force=False):
        now = time.time()
        if not force and now - self.saved < 60:
            return
        save_json(os.path.join(self.dir, "state.json"), {
            "trip": self.trip, "rest": self.rest, "rest_in": self.rest_in, "cand": self.cand,
            "prev_state": self.prev_state, "seen_t": self.seen_t, "pending": sorted(self.pending)})
        self.saved = now

    def _mark(self, *keys):
        self.gen += 1
        for k in keys:
            self.pending[k] = self.gen

    # ---- from the logger, once a second ---------------------------------
    def update(self, now, lat, lon, sog, state, tws=None, twd=None, heel=None, gust=None):
        """gust: the strongest single reading of true wind this second (tws,
        the latest, if not given)."""
        try:
            with self.lock:
                self._update(now, lat, lon, sog, state, tws, twd, heel, tws if gust is None else gust)
        except Exception as exc:              # never stop the polar log
            if time.time() - self.err_t > 3600:
                log("error: {!r}".format(exc))
                self.err_t = time.time()

    def _update(self, now, lat, lon, sog, state, tws, twd, heel, gust):
        ok = (lat is not None and lon is not None and -90 <= lat <= 90 and -180 <= lon <= 180
              and not (abs(lat) < 1e-6 and abs(lon) < 1e-6))
        if self.trip and self.seen_t and now - self.seen_t > GAP_S:
            self._end(self.seen_t, None, None, "the Vesper went quiet")
        v = self.a_sog.add(now, sog)
        g = self.peak.add(now, gust)
        w = self.a_tws.add(now, tws)
        self.a_twd.add(now, twd)
        h = self.a_heel.add(now, abs(heel) if heel is not None else None)
        if state != self.prev_state:
            if self.prev_state == "anchored" and state in ("sailing", "motoring") and not self.trip and ok:
                self._start(now, lat, lon, now, "left anchor")
            elif state == "anchored" and self.trip:
                self._end(now, lat if ok else None, lon if ok else None, "anchored")
            self.prev_state = state
        if not ok:
            return
        self.seen_t = now
        pos = [lat, lon]
        if not self.trip:
            self._resting(now, pos, state)
            self._save()
            return
        t, s = self.trip, self.trip["s"]
        dt = min(max(now - t["tick"], 0.0), 10.0)
        t["tick"] = now
        if state == "sailing":
            s["sail_s"] += dt
        elif state == "motoring":
            s["motor_s"] += dt
        if v is not None:
            s["max_sog"] = max(s["max_sog"], v)
        if w is not None:
            s["max_tws"] = max(s["max_tws"], w)
        if g is not None:
            s["gust"] = max(s["gust"], g)
        if h is not None:
            s["max_heel"] = max(s["max_heel"], h)
        if tws is not None:
            s["tws_sum"] += tws
            s["tws_n"] += 1
            if twd is not None:
                s["wx"] += tws * math.sin(math.radians(twd))
                s["wy"] += tws * math.cos(math.radians(twd))
        m = 1 if state == "motoring" else 0 if state == "sailing" else 2
        d = hav(t["crumb"], pos)
        if d >= STEP_M:
            kn = d / max(1.0, now - t["crumb_t"]) * 3600.0 / M_PER_NM
            if MIN_KN <= kn <= MAX_KN:
                s["nm"] += d / M_PER_NM
            t["crumb"], t["crumb_t"] = pos, now
            if now - t["pt_t"] >= PT_MIN_S or m != t["m"]:
                self._point(now, lat, lon, sog, m)
        elif now - t["pt_t"] >= PT_MAX_S:
            self._point(now, lat, lon, sog, m)
        if hav(t["still"], pos) > STILL_M:
            t["still"], t["snap"] = [lat, lon, now], dict(s)
        elif now - t["still"][2] >= STOP_S:
            st = t["still"]
            t["s"] = t["snap"]                # what it had done when it got there
            self._end(st[2], st[0], st[1], "stopped")
            return
        if now - self.last_cur_up >= UP_EVERY_S:
            self.last_cur_up = now
            self._mark("index", t["id"])
        self._save()

    def _resting(self, now, pos, state):
        if self.rest is None:
            self.rest, self.rest_in = pos + [now], now
            return
        d = hav(self.rest, pos)
        if d <= STILL_M:
            self.rest_in, self.away = now, 0
        elif d > START_M:
            self.away += 1
            if self.away >= START_N:
                r = self.rest
                self._start(self.rest_in or now, r[0], r[1], now, "moved off")
                self._update_moving_from_rest(now, pos)
                return
        else:
            self.away = 0
        # settled somewhere new without making a trip (re-anchored close by)
        if self.cand is None or hav(self.cand, pos) > STILL_M:
            self.cand = pos + [now]
        elif now - self.cand[2] > 600 and hav(self.rest, self.cand) > 50:
            self.rest, self.rest_in, self.cand = list(self.cand), now, None

    def _update_moving_from_rest(self, now, pos):
        # the first leg from the resting spot to here
        t = self.trip
        d = hav(t["crumb"], pos)
        kn = d / max(1.0, now - t["crumb_t"]) * 3600.0 / M_PER_NM
        if MIN_KN <= kn <= MAX_KN:
            t["s"]["nm"] += d / M_PER_NM
        t["crumb"], t["crumb_t"] = pos, now
        self._point(now, pos[0], pos[1], self.a_sog.last, 2 if self.prev_state == "anchored" else
                    1 if self.prev_state == "motoring" else 0)

    # ---- trips ----------------------------------------------------------
    def _start(self, t0, lat, lon, now, why):
        tid = str(int(t0))
        self.trip = {"id": tid, "t0": t0, "a": [round(lat, 5), round(lon, 5)], "why": why, "gi": 1,
                     "s": new_stats(), "snap": new_stats(), "crumb": [lat, lon], "crumb_t": t0,
                     "tick": now, "pt_t": 0.0, "m": -1, "still": [lat, lon, now]}
        self.away, self.cand = 0, None
        try:
            os.remove(os.path.join(self.tdir, tid + ".jsonl"))
        except OSError:
            pass
        self._point(t0, lat, lon, 0.0, 2)
        self.last_cur_up = now
        self._mark("index", tid)
        self._save(force=True)
        log("trip started ({}) {}".format(why, time.strftime("%Y-%m-%d %H:%M", time.localtime(t0))))
        if self.on_trip_start:
            try:
                self.on_trip_start(why)
            except Exception as exc:
                log("trip-start hook: {!r}".format(exc))

    def _point(self, now, lat, lon, sog, m):
        t = self.trip
        sp = self.a_sog.last if self.a_sog.last is not None else sog
        p = [int(now), round(lat, 5), round(lon, 5),
             None if sp is None else round(sp, 1),
             None if self.a_tws.last is None else round(self.a_tws.last, 1),
             None if self.a_twd.last is None else int(round(self.a_twd.last)) % 360, m]
        with open(os.path.join(self.tdir, t["id"] + ".jsonl"), "a") as fh:
            fh.write(json.dumps(p, separators=(",", ":")) + "\n")
        t["pt_t"], t["m"], t["last"] = now, m, [round(lat, 5), round(lon, 5)]

    def read_track(self, tid, until=None):
        out = []
        try:
            with open(os.path.join(self.tdir, tid + ".jsonl")) as fh:
                for line in fh:
                    try:
                        p = json.loads(line)
                    except ValueError:
                        continue                  # a half-written last line
                    if until is None or p[0] <= until + 1:
                        out.append(p)
        except OSError:
            pass
        return out

    def summary(self, t, t1, b, npts, open_=False):
        s = t["s"]
        dur = max(1.0, t1 - t["t0"])
        twd = None
        if s["wx"] or s["wy"]:
            twd = int(round(math.degrees(math.atan2(s["wx"], s["wy"])))) % 360
        out = {"id": t["id"], "t0": int(t["t0"]), "t1": int(t1), "a": t["a"], "b": b,
               "nm": round(s["nm"], 2), "sail_s": int(s["sail_s"]), "motor_s": int(s["motor_s"]),
               "max_sog": round(s["max_sog"], 1), "avg_sog": round(s["nm"] / (dur / 3600.0), 1),
               "max_tws": round(s["max_tws"], 1), "gust": round(s["gust"], 1),
               "avg_tws": round(s["tws_sum"] / s["tws_n"], 1) if s["tws_n"] else None,
               "twd": twd, "max_heel": round(s["max_heel"]) if s["max_heel"] else None,
               "pts": npts}
        if open_:
            out["open"] = True
        return out

    def _end(self, t1, lat, lon, why):
        t = self.trip
        self.trip = None
        track = self.read_track(t["id"], until=t1)
        if lat is None or lon is None:
            last = track[-1] if track else None
            lat, lon = (last[1], last[2]) if last else (t["a"][0], t["a"][1])
        b = [round(lat, 5), round(lon, 5)]
        if not track or track[-1][0] < int(t1) or track[-1][1:3] != b:
            track.append([int(t1), b[0], b[1], 0.0, None, None, track[-1][6] if track else 2])
        self.rest, self.rest_in, self.cand, self.away = [lat, lon, t1], t1, None, 0
        path = os.path.join(self.tdir, t["id"] + ".jsonl")
        if t["s"]["nm"] < MIN_NM:
            try:
                os.remove(path)
            except OSError:
                pass
            self._mark("index")
            self._save(force=True)
            log("trip dropped ({}, only {:.2f} nm)".format(why, t["s"]["nm"]))
            return
        tmp = path + ".tmp"
        with open(tmp, "w") as fh:
            for p in track:
                fh.write(json.dumps(p, separators=(",", ":")) + "\n")
        os.replace(tmp, path)
        summ = self.summary(t, t1, b, len(track))
        summ["why"] = why
        if t.get("gi"):
            summ["gi"] = 1
        elif self.logs:                       # under way when the gust changed: work it out from the log
            threading.Thread(target=self.regust, args=(self.logs,), name="logbook-gusts", daemon=True).start()
        self._drive_one(summ)                 # a polar build during the trip may already cover some of it
        self.trips = [x for x in self.trips if x.get("id") != t["id"]]
        self.trips.insert(0, summ)
        save_json(os.path.join(self.dir, "trips.json"), self.trips)
        self._mark("index", t["id"])
        self._save(force=True)
        log("trip ended ({}): {:.1f} nm in {:.1f} h".format(why, summ["nm"], (summ["t1"] - summ["t0"]) / 3600.0))
        if self.on_trip_end:
            try:
                self.on_trip_end(summ)
            except Exception as exc:
                log("after-trip hook: {!r}".format(exc))

    # ---- sailing or motoring, as the polar data has it ---------------------
    def load_drive(self):
        """Re-read polar_drive.json and correct every finished trip from it.
        polar_sync calls this after each build; a missing or half-written file
        leaves things as they are."""
        if not self.drive_path:
            return
        try:
            with open(self.drive_path) as fh:
                fix = json.load(fh).get("fix") or {}
        except (OSError, ValueError, AttributeError):
            return
        with self.lock:
            self.fix, self.fix_keys = fix, sorted(fix)
            changed = []
            for x in self.trips:
                try:
                    if x.get("id") and self._drive_one(x):
                        changed.append(x["id"])
                except Exception as exc:          # one odd record mustn't stop the rest (or the logbook)
                    log("trip {}: polar data not applied: {!r}".format(x.get("id"), exc))
            if changed:
                save_json(os.path.join(self.dir, "trips.json"), self.trips)
                self._mark("index", *changed)
                self._save(force=True)
                log("sailing and motoring updated from the polar data on {} trip{}".format(
                    len(changed), "" if len(changed) == 1 else "s"))

    def _drive_one(self, summ):
        """One finished trip's sailing and motoring time with the polar data's
        corrections applied (seconds moved between the two; the total stays
        what was logged). Returns True if anything changed."""
        if not summ.get("t0") or not summ.get("t1"):
            return False
        s0 = summ.get("sail_s0", summ.get("sail_s") or 0)
        m0 = summ.get("motor_s0", summ.get("motor_s") or 0)
        keys, fix = self.fix_keys, self.fix
        i = bisect.bisect_left(keys, minute_key(summ["t0"]))
        j = bisect.bisect_right(keys, minute_key(summ["t1"]))
        to_m = to_s = 0
        h = hashlib.sha1()
        for k in keys[i:j]:
            d, n = fix[k][0], int(fix[k][1])
            if d == "m":
                to_m += n
            else:
                to_s += n
            h.update("{}{}{}".format(k, d, n).encode())
        was = (summ.get("sail_s"), summ.get("motor_s"), summ.get("fx"))
        if to_m or to_s:
            tot = s0 + m0
            m = min(tot, max(0, m0 + to_m - to_s))
            summ.update(sail_s=int(tot - m), motor_s=int(m), sail_s0=int(s0), motor_s0=int(m0), fx=h.hexdigest()[:10])
        else:
            summ["sail_s"], summ["motor_s"] = int(s0), int(m0)
            for k in ("sail_s0", "motor_s0", "fx"):
                summ.pop(k, None)
        return was != (summ.get("sail_s"), summ.get("motor_s"), summ.get("fx"))

    def regust(self, logs):
        """The strongest gust of each finished trip from before the gust was the
        highest single reading, worked out again from the polar logs (a row a
        second, each with the true wind at that second)."""
        logs = os.path.expanduser(logs)
        with self.lock:
            todo = [(x["t0"], x["t1"], x["id"]) for x in self.trips if x.get("t1") and x.get("t0") and not x.get("gi")]
        if not todo:
            return
        days = set()
        for t0, t1, _ in todo:
            for d in range(int(t0) // 86400, int(t1) // 86400 + 1):
                days.add(time.strftime("%Y-%m-%d", time.gmtime(d * 86400)))
        best = {tid: None for _, _, tid in todo}
        peaks = {tid: Peak() for _, _, tid in todo}
        seen = set()
        epoch = {}
        for day in sorted(days):
            for path in sorted(glob.glob(os.path.join(logs, "polar_{}*.csv".format(day)))):
                try:
                    with open(path, newline="") as fh:
                        for n, r in enumerate(csv.DictReader(fh)):
                            if n % 20000 == 19999:
                                time.sleep(0.05)      # a one-off in the background: leave the logger room
                            utc = r.get("utc") or ""
                            k = utc[:16]
                            m = epoch.get(k)
                            if m is None:
                                try:
                                    m = epoch[k] = calendar.timegm(time.strptime(k, "%Y-%m-%dT%H:%M"))
                                except ValueError:
                                    continue
                            try:
                                now = m + int(utc[17:19])
                                v = float(r.get("tws") or "nan")
                            except ValueError:
                                continue
                            if v != v:
                                v = None
                            for t0, t1, tid in todo:
                                if t0 <= now <= t1:
                                    seen.add(tid)
                                    g = peaks[tid].add(now, v)
                                    if g is not None and (best[tid] is None or g > best[tid]):
                                        best[tid] = g
                except OSError as exc:
                    log("gusts: {} not read: {!r}".format(os.path.basename(path), exc))
        changed = []
        with self.lock:
            for x in self.trips:
                tid = x.get("id")
                if tid not in best or x.get("gi"):
                    continue
                if best[tid] is not None:
                    x["gust"], x["gi"] = round(best[tid], 1), 1
                elif tid not in seen:
                    x["gi"] = -1                  # no log left for it: the 5-second gust stays
                else:
                    x["gi"] = 1                   # logged, but no wind readings
                changed.append(tid)
            if changed:
                save_json(os.path.join(self.dir, "trips.json"), self.trips)
                self._mark("index", *changed)
                self._save(force=True)
        if changed:
            log("strongest gust worked out again (highest single reading) for {} trip{}".format(
                len(changed), "" if len(changed) == 1 else "s"))

    def drive_track(self, track):
        """A finished trip's track with each point's sailing/motoring as the
        polar data has it (points with the state not set are left alone)."""
        fix = self.fix
        if fix:
            for p in track:
                if len(p) > 6 and p[6] in (0, 1):
                    f = fix.get(minute_key(p[0]))
                    if f:
                        p[6] = 1 if f[0] == "m" else 0
        return track

    def current(self, now=None):
        """The trip under way as a summary (None when resting)."""
        t = self.trip
        if not t:
            return None
        b = t.get("last") or t["a"]
        return self.summary(t, self.seen_t or now or time.time(), b, 0, open_=True)

    # ---- uploads (background) -------------------------------------------
    def _house(self):
        while not self.stop.wait(15):
            try:
                self._house_once()
            except Exception as exc:
                if time.time() - self.err_t > 3600:
                    log("upload error: {!r}".format(exc))
                    self.err_t = time.time()

    def _house_once(self):
        now = time.time()
        jobs = []
        with self.lock:
            if self.trip and self.seen_t and now - self.seen_t > GAP_S:
                self._end(self.seen_t, None, None, "the Vesper went quiet")
            self._save()
            if not self.pending or now < self.next_up:
                return
            for key, gen in list(self.pending.items()):
                if key == "index":
                    doc = {"at": int(now * 1000), "current": self.current(now), "trips": self.trips[:KEEP_TRIPS]}
                    jobs.append((key, gen, "logbook/" + VESSEL_ID, json.dumps(doc, separators=(",", ":")), None))
                else:
                    if self.trip and self.trip["id"] == key:
                        summ = self.current(now)
                    else:
                        summ = next((x for x in self.trips if x.get("id") == key), None)
                    if summ is None:              # a dropped trip
                        self.pending.pop(key, None)
                        continue
                    jobs.append((key, gen, "logtrack/{}-{}".format(VESSEL_ID, key), None, dict(summ)))
        done, failed = [], None
        for key, gen, path, data, summ in jobs:
            if data is None:
                track = self.read_track(key, until=None if summ.get("open") else summ["t1"])
                if not summ.get("open"):
                    self.drive_track(track)
                summ["pts"] = len(track)
                summ["track"] = thin(track, UP_POINTS)
                data = json.dumps(summ, separators=(",", ":"))
            try:
                self._patch(path, data)
                done.append((key, gen))
            except Exception as exc:
                failed = exc
                break
        with self.lock:
            for key, gen in done:
                if self.pending.get(key) == gen:
                    self.pending.pop(key, None)
            if failed is not None:
                self.next_up = now + self.backoff
                if self.backoff == 60.0:
                    log("upload failed, will keep trying: {}".format(failed))
                self.backoff = min(self.backoff * 2, 1800.0)
            else:
                self.backoff = 60.0
            self._save(force=bool(done))

    def _patch(self, path, data):
        body = json.dumps({"fields": {"data": {"stringValue": data},
                                      "at": {"integerValue": str(int(time.time() * 1000))}}}).encode()
        req = urllib.request.Request("{}/{}".format(FS, path), data=body, method="PATCH",
                                     headers={"Content-Type": "application/json", **fs_auth()})
        with urllib.request.urlopen(req, timeout=30) as r:
            r.read()
