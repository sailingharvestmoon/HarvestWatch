#!/usr/bin/env python3
"""
Harvest Moon - Sailing / Motoring / Anchored, set from the Harvest Watch app
=============================================================================
Runs inside polar_logger.py on its own thread. The state tells the polar
logger which time to learn from (sailing only), the logbook where trips
start and end, and the cabin display what to show.

It can be set three ways, and the newest change wins:
  * the app (Instruments tab, or setting the anchor watch),
  * the cabin display's side buttons (frame.py, as before),
  * automatically: Sailing when the boat moves off while still marked Anchored,
    and Anchored when a trip ends with it staying put for half an hour
    (the logbook calls set() for both).

Firestore boatstate/<vessel>:
  want, wantAt       written by the app: the state picked and when (ms)
  state, since, src  written here: the state in effect, since when (ms), and
                     who set it (app, frame, auto)
Checked every 30 seconds. The state goes into the same file the frame's
buttons write, so everything on the Pi follows it.
"""

import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
try:
    import fsauth

    def fs_auth():
        return fsauth.headers()
except Exception:
    def fs_auth():
        return {}

PROJECT_ID = os.environ.get("PROJECT_ID", "harvest-moon-watch").strip()
VESSEL_ID = os.environ.get("VESSEL_ID", "harvest-moon").strip()
DOC = "https://firestore.googleapis.com/v1/projects/{}/databases/(default)/documents/boatstate/{}".format(PROJECT_ID, VESSEL_ID)
STATES = ("sailing", "motoring", "anchored")
EVERY_S = 30


def log(msg):
    print("[boatstate] " + msg, file=sys.stderr, flush=True)


class BoatState:
    def __init__(self, files, mine=None):
        self.files = files                    # the files the frame and the logger read
        self.mine = mine or files[-1]         # the one written here (the polar folder)
        self.published = None
        self.err_t = 0.0
        threading.Thread(target=self._loop, name="boatstate", daemon=True).start()

    def current(self):
        """(state, since in s, src) - the newest valid file, as the logger and the frame read them."""
        best = None
        for p in self.files:
            try:
                with open(p) as fh:
                    st = json.load(fh)
                since = float(st.get("since") or 0)
            except (OSError, ValueError, TypeError, AttributeError):
                continue
            if st.get("state") in STATES and (best is None or since > best[1]):
                best = (st["state"], since, st.get("src") or "frame")
        return best or ("sailing", 0.0, "default")

    def set(self, state, src, since=None):
        if state not in STATES:
            return False
        cur = self.current()
        if cur[0] == state:
            return False
        st = {"state": state, "since": since or time.time(), "src": src}
        try:
            tmp = self.mine + ".tmp"
            with open(tmp, "w") as fh:
                json.dump(st, fh)
            os.chmod(tmp, 0o644)
            os.replace(tmp, self.mine)
        except OSError as exc:
            log("could not save: {}".format(exc))
            return False
        log("now {} (set by {})".format(state, src))
        return True

    def _loop(self):
        time.sleep(5)
        while True:
            try:
                self._once()
            except Exception as exc:
                if time.time() - self.err_t > 3600:
                    log("error: {!r}".format(exc))
                    self.err_t = time.time()
            time.sleep(EVERY_S)

    def _once(self):
        f = {}
        try:
            with urllib.request.urlopen(urllib.request.Request(DOC), timeout=20) as r:
                f = json.load(r).get("fields", {})
        except urllib.error.HTTPError as exc:
            if exc.code != 404:
                raise
        want = (f.get("want") or {}).get("stringValue")
        at = int((f.get("wantAt") or {}).get("integerValue") or 0) / 1000.0
        cur = self.current()
        if want in STATES and at > cur[1] + 1 and want != cur[0]:
            self.set(want, "app", since=at)
            cur = self.current()
        pub = (cur[0], int(cur[1] * 1000), cur[2])
        if pub != self.published:
            fields = {"state": {"stringValue": pub[0]}, "since": {"integerValue": str(pub[1])},
                      "src": {"stringValue": pub[2]}, "at": {"integerValue": str(int(time.time() * 1000))}}
            q = "&".join("updateMask.fieldPaths=" + k for k in fields)
            req = urllib.request.Request(DOC + "?" + q, data=json.dumps({"fields": fields}).encode(), method="PATCH",
                                         headers={"Content-Type": "application/json", **fs_auth()})
            with urllib.request.urlopen(req, timeout=20) as r:
                r.read()
            self.published = pub
