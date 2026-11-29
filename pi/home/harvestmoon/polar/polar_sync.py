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

Firestore: polars/<vessel>  {data: polar.json as text, at}
           polars/<vessel>-cfg  (written by the app's "Check the data" page)
             exclude    days to leave out, "YYYY-MM-DD,YYYY-MM-DD"
             rebuildAt  a rebuild asked for at this time (ms)
           read every 5 minutes; the last copy is kept for when there's no internet.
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
DAILY_HOUR = 4


def log(msg):
    print("[polar] " + msg, file=sys.stderr, flush=True)


class PolarSync:
    def __init__(self, log_dir, folder=HERE, upload=True):
        self.log_dir = os.path.expanduser(log_dir)
        self.json = os.path.join(folder, "polar.json")
        self.pol = os.path.join(folder, "polar_auto.pol")
        self.out = os.path.join(folder, "polar_build.log")
        self.state_path = os.path.join(folder, "polar_sync.json")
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
        ex = ",".join(sorted(d for d in (f.get("exclude", {}).get("stringValue") or "").split(",") if d.strip()))
        ask = int(f.get("rebuildAt", {}).get("integerValue") or 0)
        if ex != self.st.get("exclude", "") or ask > self.st.get("asked", 0):
            self.st["exclude"], self.st["asked"] = ex, ask
            self._save()
            self.request("asked from the app" + (" (leaving out {})".format(ex) if ex else ""))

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
        if why:
            self._build(why)
        if self.upload and os.path.exists(self.json) and now >= self.next_up:
            m = os.path.getmtime(self.json)
            if m > self.st.get("uploaded", 0):
                self._upload(m)

    def _build(self, why):
        log("rebuilding ({})".format(why))
        cmd = [sys.executable, os.path.join(HERE, "polar_build.py"), "--log-dir", self.log_dir,
               "--out", self.pol, "--json", self.json, "--percentile", str(PERCENTILE)]
        if self.st.get("exclude"):
            cmd += ["--exclude", self.st["exclude"]]
        try:
            with open(self.out, "w") as fh:
                r = subprocess.run(cmd, stdout=fh, stderr=subprocess.STDOUT, timeout=1800,
                                   preexec_fn=lambda: os.nice(19))
            self.st["built"] = time.time()
            self._save()
            try:
                with open(self.json) as fh:
                    d = json.load(fh)
                log("built: {} ({} of {} cells measured, {} h sailing)".format(
                    d.get("status"), d.get("measured", 0), d.get("cells", 120), d.get("hours", 0)))
            except (OSError, ValueError):
                log("build finished with code {}, no polar.json".format(r.returncode))
        except subprocess.TimeoutExpired:
            log("build took too long - stopped")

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
