#!/usr/bin/env python3
"""
Harvest Moon - learned polar, rebuilt and sent to the app by itself
====================================================================
Runs inside polar_logger.py, on its own background thread. It runs
polar_build.py (niced, so the logger never waits) and uploads the result
for the passage router in the app:

  * after every logged trip with some sailing in it (the logbook asks),
  * once a day after 04:00 if there are new logs since the last build,
  * ten minutes after the first start on a Pi that has never built one.

The build uses the 70th percentile of measured speed - what she does on an
ordinary day, not her best - which is the honest number for passage
planning (see POLAR_README.md). Unmeasured cells come from the design
estimate, scaled by how she compares where she has been measured.

Files (next to this one):
  polar_auto.pol     the table in the usual .pol format
  polar.json         the same for the app, plus how many cells are measured
  polar_build.log    what the last build printed
  polar_sync.json    when it last built and uploaded
  polar_drive.json   sailing or motoring where the polar data differs from the
                     switch; the logbook corrects its trips from it (on_built)

Firestore: polars/<vessel>  {data: polar.json as text, at}
           polars/<vessel>-cfg  (written by the app's "Check the data" page)
             exclude    days to leave out, "YYYY-MM-DD,YYYY-MM-DD"
             cuts       stretches to leave out of the polar, "from/to;from/to" (minutes, UTC)
             keeps      stretches marked Sailing (the switch or the data said motoring)
             motor      stretches marked Motoring (the switch said sailing)
             rebuildAt  a rebuild asked for at this time (ms)
           read every 5 minutes; the last copy is kept for when there's no internet.
           polars/<vessel>-day-<YYYY-MM-DD>  each day's minute-by-minute timeline,
             for the app's day view; only days that changed are sent again.
"""

import json
import os
import subprocess
import sys
import threading
import time
import glob

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
try:
    import fsauth

    def fs_auth():
        return fsauth.headers()
except Exception:
    def fs_auth():
        return {}

import urllib.error
import urllib.request

PROJECT_ID = os.environ.get("PROJECT_ID", "harvest-moon-watch").strip()
VESSEL_ID = os.environ.get("VESSEL_ID", "harvest-moon").strip()
FS = "https://firestore.googleapis.com/v1/projects/{}/databases/(default)/documents".format(PROJECT_ID)
PERCENTILE = 70
# Learn only from this day on: the first sail with the Max-Prop 3 (it has far
# less drag under sail than the old propeller). The app can change it (cfg
# field "since"; "all" for every day). Sailing before it makes a second polar,
# polars/<vessel>-before: the old propeller, kept for comparison and as the
# router's fallback until the new one has enough measured.
LEARN_FROM_DEFAULT = "2026-10-23"
DAILY_HOUR = 4
BUILD_VERSION = 10         # bump when polar_build.py changes how it reads the logs: rebuilds at once


def log(msg):
    print("[polar] " + msg, file=sys.stderr, flush=True)


class PolarSync:
    def __init__(self, log_dir, folder=HERE, upload=True):
        self.log_dir = os.path.expanduser(log_dir)
        self.json = os.path.join(folder, "polar.json")
        self.pol = os.path.join(folder, "polar_auto.pol")
        self.json_b = os.path.join(folder, "polar_before.json")
        self.pol_b = os.path.join(folder, "polar_before.pol")
        self.out = os.path.join(folder, "polar_build.log")
        self.cfg_path = os.path.join(folder, "polar_cfg.json")
        self.days_dir = os.path.join(folder, "polar_days")
        self.cache = os.path.join(folder, "polar_cache")
        self.state_path = os.path.join(folder, "polar_sync.json")
        self.drive = os.path.join(folder, "polar_drive.json")
        self.on_built = None                  # called after each build (the logbook re-reads polar_drive.json)
        self.upload = upload
        self.want = threading.Event()
        self.why = ""
        self.started = time.time()
        self.next_up, self.backoff = 0.0, 60.0
        self.st = {}
        try:
            with open(self.state_path) as fh:
                self.st = json.load(fh)
        except (OSError, ValueError):
            pass
        threading.Thread(target=self._loop, name="polar-sync", daemon=True).start()

    def request(self, why):
        """Ask for a rebuild (the logbook calls this when a trip ends)."""
        self.why = why
        self.want.set()

    def trip_ended(self, summ):
        if (summ.get("sail_s") or 0) >= 1800:
            self.request("after the trip of {:.1f} nm".format(summ.get("nm") or 0))

    def _save(self):
        tmp = self.state_path + ".tmp"
        with open(tmp, "w") as fh:
            json.dump(self.st, fh)
        os.replace(tmp, self.state_path)

    def _newest_log(self):
        try:
            return max((os.path.getmtime(p) for p in glob.glob(os.path.join(self.log_dir, "polar_*.csv"))), default=0)
        except OSError:
            return 0

    def _loop(self):
        time.sleep(120)                       # let the logger settle after a start
        n = 0
        while True:
            self.want.wait(60)
            try:
                if n % 5 == 0:
                    self._cfg()
                n += 1
                self._once()
            except Exception as exc:
                log("error: {!r}".format(exc))

    def _cfg(self):
        """The app's choices: days to leave out, and "rebuild now"."""
        try:
            req = urllib.request.Request("{}/polars/{}-cfg".format(FS, VESSEL_ID))
            with urllib.request.urlopen(req, timeout=20) as r:
                f = json.load(r).get("fields", {})
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return                        # nothing chosen yet
            return
        except Exception:
            return                            # offline: keep the last copy
        sv = lambda k: f.get(k, {}).get("stringValue") or ""
        ex = ",".join(sorted(d for d in sv("exclude").split(",") if d.strip()))
        cuts, keeps, motor, since = sv("cuts"), sv("keeps"), sv("motor"), sv("since")
        ask = int(f.get("rebuildAt", {}).get("integerValue") or 0)
        was = tuple(self.st.get(k, "") for k in ("exclude", "cuts", "keeps", "motor", "since"))
        if (ex, cuts, keeps, motor, since) != was or ask > self.st.get("asked", 0):
            self.st.update(exclude=ex, cuts=cuts, keeps=keeps, motor=motor, since=since, asked=ask)
            self._save()
            self.request("asked from the app")

    def _once(self):
        now = time.time()
        lt = time.localtime(now)
        day = time.strftime("%Y-%m-%d", lt)
        why = None
        if self.want.is_set():
            why = self.why or "asked"
            self.want.clear()
        elif lt.tm_hour >= DAILY_HOUR and self.st.get("day") != day:
            self.st["day"] = day
            self._save()
            if self._newest_log() > self.st.get("built", 0):
                why = "daily"
        elif not self.st.get("built") and now - self.started > 600:
            why = "first build on this Pi"
        elif self.st.get("version") != BUILD_VERSION:
            why = "the build method changed"
        if why:
            self._build(why)
        if self.upload and os.path.exists(self.json) and now >= self.next_up:
            m = os.path.getmtime(self.json)
            if m > self.st.get("uploaded", 0):
                self._upload(m)
            if now >= self.next_up:
                self._upload_days()
            if now >= self.next_up and os.path.exists(self.json_b):
                mb = os.path.getmtime(self.json_b)
                if mb > self.st.get("uploaded_b", 0):
                    try:
                        with open(self.json_b) as fh:
                            self._patch("polars/{}-before".format(VESSEL_ID), fh.read())
                        self.st["uploaded_b"] = mb
                        self._save()
                        log("sent the before-the-prop polar to the app")
                    except Exception as exc:
                        log("before polar not sent: {}".format(exc))

    def _status(self, **kw):
        """What the last build did, for checking from afar: polars/<vessel>-status."""
        try:
            with open(self.out) as fh:
                tail = fh.read()[-6000:]
        except OSError:
            tail = ""
        kw.update(at=int(time.time() * 1000), tail=tail)
        try:
            self._patch("polars/{}-status".format(VESSEL_ID), json.dumps(kw))
        except Exception as exc:
            log("status not sent: {}".format(exc))

    def learn_from(self):
        v = (self.st.get("since") or LEARN_FROM_DEFAULT).strip()
        return None if v == "all" or len(v) != 10 else v

    def _build(self, why):
        log("rebuilding ({})".format(why))
        t0 = time.time()
        rng = lambda t: [x.split("/", 1) for x in t.split(";") if "/" in x]
        with open(self.cfg_path, "w") as fh:
            json.dump({"exclude": [d for d in self.st.get("exclude", "").split(",") if d],
                       "cuts": rng(self.st.get("cuts", "")), "keeps": rng(self.st.get("keeps", "")),
                       "motor": rng(self.st.get("motor", ""))}, fh)
        cmd = [sys.executable, os.path.join(HERE, "polar_build.py"), "--log-dir", self.log_dir,
               "--out", self.pol, "--json", self.json, "--percentile", str(PERCENTILE),
               "--cfg", self.cfg_path, "--days-dir", self.days_dir, "--cache", self.cache, "--drive", self.drive]
        lf = self.learn_from()
        if lf:
            cmd += ["--learn-from", lf]
        try:
            with open(self.out, "w") as fh:
                r = subprocess.run(cmd, stdout=fh, stderr=subprocess.STDOUT, timeout=3600,
                                   preexec_fn=lambda: os.nice(19))
            self.st["built"] = time.time()
            self.st["version"] = BUILD_VERSION
            self._save()
            self._status(why=why, code=r.returncode, secs=round(time.time() - t0))
            try:
                with open(self.json) as fh:
                    d = json.load(fh)
                log("built: {} ({} of {} cells measured, {} h sailing)".format(
                    d.get("status"), d.get("measured", 0), d.get("cells", 120), d.get("hours", 0)))
            except (OSError, ValueError):
                log("build finished with code {}, no polar.json".format(r.returncode))
            if self.on_built:
                try:
                    self.on_built()
                except Exception as exc:
                    log("after-build hook: {!r}".format(exc))
            self._build_before(lf)
        except subprocess.TimeoutExpired:
            # Don't start straight over: wait for the next trip, the next day or the app.
            self.st["built"] = time.time()
            self.st["version"] = BUILD_VERSION
            self._save()
            log("build took over an hour - stopped; trying again tomorrow or when asked")
            self._status(why=why, code="timeout", secs=round(time.time() - t0))

    def _build_before(self, lf):
        """The polar from before the learn-from day (the old propeller), once
        per date: those days don't change."""
        if not lf or (self.st.get("before_for") == lf and self.st.get("before_ver") == BUILD_VERSION and os.path.exists(self.json_b)):
            return
        from datetime import date, timedelta
        until = (date.fromisoformat(lf) - timedelta(days=1)).isoformat()
        cmd = [sys.executable, os.path.join(HERE, "polar_build.py"), "--log-dir", self.log_dir,
               "--out", self.pol_b, "--json", self.json_b, "--percentile", str(PERCENTILE),
               "--cfg", self.cfg_path, "--cache", self.cache, "--until", until]
        try:
            with open(self.out + ".before", "w") as fh:
                subprocess.run(cmd, stdout=fh, stderr=subprocess.STDOUT, timeout=3600, preexec_fn=lambda: os.nice(19))
            self.st["before_for"], self.st["before_ver"] = lf, BUILD_VERSION
            self._save()
            log("built the polar from before {}".format(lf))
        except subprocess.TimeoutExpired:
            log("the before-{} polar took too long".format(lf))

    def _patch(self, path, data):
        body = json.dumps({"fields": {"data": {"stringValue": data},
                                      "at": {"integerValue": str(int(time.time() * 1000))}}}).encode()
        req = urllib.request.Request("{}/{}".format(FS, path), data=body, method="PATCH",
                                     headers={"Content-Type": "application/json", **fs_auth()})
        with urllib.request.urlopen(req, timeout=30) as r:
            r.read()

    def _upload_days(self):
        """Each day's timeline that has changed since it was last sent."""
        import hashlib
        sent = self.st.setdefault("days", {})
        try:
            names = sorted(n for n in os.listdir(self.days_dir) if n.endswith(".json"))
        except OSError:
            return
        done = 0
        for name in names:
            with open(os.path.join(self.days_dir, name)) as fh:
                data = fh.read()
            h = hashlib.sha1(data.encode()).hexdigest()[:16]
            day = name[:-5]
            if sent.get(day) == h:
                continue
            try:
                self._patch("polars/{}-day-{}".format(VESSEL_ID, day), data)
            except Exception as exc:
                if self.backoff == 60.0:
                    log("day upload failed, will keep trying: {}".format(exc))
                self.next_up = time.time() + self.backoff
                self.backoff = min(self.backoff * 2, 1800.0)
                break
            sent[day] = h
            done += 1
        if done:
            self._save()
            log("sent {} day timeline{} to the app".format(done, "" if done == 1 else "s"))

    def _upload(self, mtime):
        try:
            with open(self.json) as fh:
                data = fh.read()
            json.loads(data)
            body = json.dumps({"fields": {"data": {"stringValue": data},
                                          "at": {"integerValue": str(int(time.time() * 1000))}}}).encode()
            req = urllib.request.Request("{}/polars/{}".format(FS, VESSEL_ID), data=body, method="PATCH",
                                         headers={"Content-Type": "application/json", **fs_auth()})
            with urllib.request.urlopen(req, timeout=30) as r:
                r.read()
            self.st["uploaded"] = mtime
            self._save()
            self.backoff = 60.0
            log("uploaded to the app")
        except Exception as exc:
            if self.backoff == 60.0:
                log("upload failed, will keep trying: {}".format(exc))
            self.next_up = time.time() + self.backoff
            self.backoff = min(self.backoff * 2, 1800.0)
