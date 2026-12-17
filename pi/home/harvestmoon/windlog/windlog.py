#!/usr/bin/env python3
"""
Harvest Moon - wind recorder (Vesper -> spreadsheets)
-----------------------------------------------------
Keeps every wind reading the Vesper sends, so the gust the app shows can be
checked against the instrument. It only records: it changes nothing the app,
the anchor guard or the cabin display does.

It opens its OWN read-only connection to the Vesper (several readers are fine,
as sensors.py and guard.py already do) and writes, in /var/lib/windlog:

  raw-<day>.csv        every wind sentence exactly as received, with the time
                       (plus heading and paddlewheel sentences). Pi only;
                       gzipped after the day ends.
  seconds-<day>.csv    one row per second: how many readings, the highest and
                       the average true wind, the Vesper's apparent wind, the
                       boat speed used for true wind.
  minutes-<day>.csv    one row per minute: the gust the app was showing, and
                       what the Vesper sent - the highest single reading in
                       the same hour, and at the moment the app says the gust
                       happened - with a check column (same / app higher /
                       app lower).

True wind is worked out the way sensors.py does it for the app (the same
formula; boat speed counts as 0 at anchor), so the two can be compared. The
recorder does NOT drop anything as a glitch: "vesper_highest_hour_kn" is the
highest of every reading that passed its checksum, and
"vesper_highest_no_spikes_kn" is the same with sensors.py's lone-spike rule
applied, so a gust the app ignored as a spike shows as such.

The app's gust is read from the database (telemetry/<vessel>: gustKn, gustAt,
updatedAt) every 30 s and compared against the hour before ITS update time.

Both CSVs go up to the database, one document per hour
(windlog/<vessel>-<day>-<hour>: fields min, sec, day, updatedAt...), for the
app's Wind log page to download. Everything older than KEEP_DAYS is deleted,
on the Pi and in the database.

Environment (windlog.service):
  XB_HOST / XB_PORT   the Vesper      (192.168.1.167 / 39150)
  PROJECT_ID          Firebase project (harvest-moon-watch)
  VESSEL_ID           (harvest-moon)
  WINDLOG_DIR         where the files go (/var/lib/windlog, which the service's
                      StateDirectory= makes; ~/windlog-data when run by hand)
  KEEP_DAYS           (30)

Standard library only.
"""

import os, sys, json, time, math, gzip, glob, shutil, socket, threading
import urllib.request, urllib.error
from collections import deque
from datetime import datetime, timedelta

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
try:
    import fsauth
    def fs_auth():
        return fsauth.headers()
except Exception:
    def fs_auth():
        return {}

XB_HOST     = os.environ.get("XB_HOST", "192.168.1.167")
XB_PORT     = int(os.environ.get("XB_PORT", "39150"))
PROJECT_ID  = os.environ.get("PROJECT_ID", "harvest-moon-watch").strip()
VESSEL_ID   = os.environ.get("VESSEL_ID", "harvest-moon").strip()
DATA_DIR    = os.environ.get("WINDLOG_DIR", os.path.expanduser("~/windlog-data"))
KEEP_DAYS   = int(os.environ.get("KEEP_DAYS", "30"))
STALL_SEC   = 90          # no NMEA for this long => reconnect (as sensors.py)
FRESH_SEC   = 45          # paddlewheel / GPS speed older than this is ignored (as sensors.py)
MIN_FREE_MB = 500         # below this much free disk, stop writing the raw file
FS = f"https://firestore.googleapis.com/v1/projects/{PROJECT_ID}/databases/(default)/documents"

# ---- the same rules sensors.py applies (see its wind filter) ----------------
WIND_MAX_KT  = 70.0
BOAT_MAX_KT  = 12.0
UNDERWAY_SOG = 1.0
SPIKE_KT     = 12.0
_TO_KT = {'N': 1.0, 'K': 0.539957, 'M': 1.943844}
RAW_TYPES = ("MWV", "VWR", "VWT", "MWD", "VHW", "HDG")

MIN_HEADER = ("time,readings,rejected,wind_avg_kn,wind_max_kn,app_gust_kn,app_gust_time,"
              "vesper_at_that_time_kn,vesper_highest_hour_kn,vesper_highest_hour_time,"
              "vesper_highest_no_spikes_kn,check")
SEC_HEADER = ("time,readings,rejected,wind_max_kn,wind_avg_kn,apparent_max_kn,"
              "apparent_angle_at_max_deg,boat_speed_used_kn,sog_kn,heading_mag_deg,vesper_true_max_kn")


def log(msg):
    print(msg, flush=True)


def checksum_ok(line):
    line = line.strip()
    if not line.startswith('$'): return False
    if '*' not in line: return True
    body, _, ck = line[1:].partition('*')
    try: want = int(ck[:2], 16)
    except ValueError: return False
    got = 0
    for ch in body: got ^= ord(ch)
    return got == want


def fnum(s):
    try: return float(s)
    except (TypeError, ValueError): return None


def parse_mwv(sentence):
    """('R' or 'T', angle, knots) for a good MWV; ('bad', reason) for one that
    fails the checks sensors.py makes; None for anything else."""
    p = sentence.strip().split('*')[0].split(',')
    if len(p) < 4 or not p[0].endswith('MWV') or p[2] not in ('R', 'T'):
        return None
    if not checksum_ok(sentence): return ('bad', 'bad checksum')
    if len(p) > 5 and p[5].strip().upper().startswith('V'): return ('bad', 'flagged invalid')
    unit = (p[4].strip().upper() if len(p) > 4 else '') or 'N'
    if unit not in _TO_KT: return ('bad', 'unknown units')
    ang, spd = fnum(p[1]), fnum(p[3])
    if ang is None or spd is None: return ('bad', 'empty')
    kt = spd * _TO_KT[unit]
    if not (-180 <= ang <= 360) or not (0 <= kt <= WIND_MAX_KT): return ('bad', 'out of range')
    return (p[2], ang % 360, kt)


def true_speed(awa, aws, boat):
    a = math.radians(awa)
    return math.hypot(aws * math.cos(a) - boat, aws * math.sin(a))


def r1(x):
    return "" if x is None else f"{x:.1f}"


def hms(t):
    return datetime.fromtimestamp(t).strftime("%H:%M:%S")


class Recorder:
    """Everything that happens on the Vesper's thread. Only this thread touches
    the readings; the uploader sees the files and self.app / self.status."""

    def __init__(self, data_dir, now=None):
        self.dir = data_dir
        try:
            os.makedirs(self.dir, exist_ok=True)
            t = os.path.join(self.dir, ".write-test")
            open(t, "w").close(); os.remove(t)
        except OSError as e:
            log(f"windlog: can't write in {self.dir}: {e}. The service needs "
                "StateDirectory=windlog and WINDLOG_DIR=/var/lib/windlog.")
            raise
        self.started = now if now is not None else time.time()
        self.hist = deque()                 # (t, true kn) for the last ~62 min
        self.stw = self.sog = self.hdg = None   # (value, t)
        self.sec = None                     # stats for the second being filled
        self.minute = None                  # stats for the minute being filled
        self.app = None                     # (gustKn, gustAt s, updatedAt s), set by the uploader
        self.raw_f = None; self.raw_day = None; self.raw_last_flush = 0.0; self.raw_off = False
        self.last_reading = None
        self.rate = deque(maxlen=120)       # readings per second, recent
        self.rejected = {}                  # why -> count, since starting

    # -- files --------------------------------------------------------------
    def path(self, kind, day):
        return os.path.join(self.dir, f"{kind}-{day}.csv")

    def append(self, kind, day, header, row):
        p = self.path(kind, day)
        new = not os.path.exists(p)
        with open(p, "a") as f:
            if new: f.write(header + "\n")
            f.write(row + "\n")

    def raw(self, t, line):
        if self.raw_off: return
        day = datetime.fromtimestamp(t).strftime("%Y-%m-%d")
        if day != self.raw_day:
            if self.raw_f: self.raw_f.close()
            self.raw_f = open(self.path("raw", day), "a"); self.raw_day = day
        self.raw_f.write(datetime.fromtimestamp(t).strftime("%H:%M:%S.%f")[:-3] + "," + line.strip() + "\n")
        if t - self.raw_last_flush > 5:
            self.raw_f.flush(); self.raw_last_flush = t

    # -- readings -------------------------------------------------------------
    def fresh(self, v, t):
        return v[0] if v is not None and t - v[1] <= FRESH_SEC else None

    def boat_speed(self, t):
        """sensors.py's true_wind_boat_speed: 0 at anchor or without a paddlewheel."""
        stw, sog = self.fresh(self.stw, t), self.fresh(self.sog, t)
        if stw is None: return 0.0
        if sog is not None and sog < UNDERWAY_SOG: return 0.0
        return stw if 0 <= stw <= BOAT_MAX_KT else 0.0

    def line(self, line, t):
        self.tick(t)
        s = line.strip()
        if not s.startswith('$') or len(s) < 7: return
        typ = s.split(',')[0][3:]
        if typ in RAW_TYPES: self.raw(t, s)
        p = s.split('*')[0].split(',')
        try:
            if typ == 'MWV':
                w = parse_mwv(s)
                if w is None: return
                if w[0] == 'bad':
                    self.reject(w[1], t); return
                if w[0] == 'T':
                    self.sec_stats(t)['vtrue'] = max(self.sec_stats(t)['vtrue'] or 0, w[2]); return
                awa, aws = w[1], w[2]
                boat = self.boat_speed(t)
                tws = true_speed(awa, aws, boat)
                st = self.sec_stats(t)
                st['n'] += 1; st['sum'] += tws
                if st['max'] is None or tws > st['max']: st['max'] = tws
                if st['amax'] is None or aws > st['amax']: st['amax'], st['aang'] = aws, awa
                st['boat'] = boat
                self.hist.append((t, tws)); self.last_reading = t
            elif typ == 'VHW' and len(p) > 5 and p[5]:
                v = fnum(p[5])
                if v is not None and 0 <= v <= BOAT_MAX_KT: self.stw = (v, t)
            elif typ == 'RMC' and len(p) > 7 and p[2] == 'A':
                v = fnum(p[7])
                if v is not None: self.sog = (v, t)
            elif typ == 'HDG' and len(p) > 1 and p[1]:
                v = fnum(p[1])
                if v is not None: self.hdg = (v, t)
        except Exception as e:
            log(f"couldn't read {s[:40]}: {e}")

    def reject(self, why, t):
        self.rejected[why] = self.rejected.get(why, 0) + 1
        self.sec_stats(t)['rej'] += 1

    def sec_stats(self, t):
        k = int(t)
        if self.sec is None or self.sec['k'] != k:
            self.flush_second()
            self.sec = {'k': k, 'n': 0, 'sum': 0.0, 'max': None, 'amax': None, 'aang': None,
                        'boat': None, 'rej': 0, 'vtrue': None}
        return self.sec

    def flush_second(self):
        s, self.sec = self.sec, None
        if s is None or (s['n'] == 0 and s['vtrue'] is None and s['rej'] == 0): return
        t = s['k']; dt = datetime.fromtimestamp(t)
        self.rate.append(s['n'])
        sog = self.fresh(self.sog, t); hdg = self.fresh(self.hdg, t)
        row = ",".join([dt.strftime("%Y-%m-%d %H:%M:%S"), str(s['n']), str(s['rej']),
                        r1(s['max']), r1(s['sum'] / s['n'] if s['n'] else None), r1(s['amax']),
                        "" if s['aang'] is None else str(round(s['aang'])), r1(s['boat']),
                        r1(sog), "" if hdg is None else str(round(hdg)), r1(s['vtrue'])])
        self.append("seconds", dt.strftime("%Y-%m-%d"), SEC_HEADER, row)
        m = self.minute_stats(t)
        m['n'] += s['n']; m['rej'] += s['rej']; m['sum'] += s['sum']
        if s['max'] is not None and (m['max'] is None or s['max'] > m['max']): m['max'] = s['max']

    def minute_stats(self, t):
        k = int(t // 60)
        if self.minute is None or self.minute['k'] != k:
            self.flush_minute()
            self.minute = {'k': k, 'n': 0, 'rej': 0, 'sum': 0.0, 'max': None}
        return self.minute

    # -- the check: the app's gust against what the Vesper sent ------------------
    def window(self, t0, t1):
        return [(t, v) for (t, v) in self.hist if t0 < t <= t1]

    def is_spike(self, i, pts):
        """sensors.py's PeakFilter: a reading counts only with a neighbour
        within 3 s, and not more than SPIKE_KT above its neighbours."""
        t, v = pts[i]
        nb = [pts[j][1] for j in (i - 1, i + 1) if 0 <= j < len(pts) and abs(pts[j][0] - t) <= 3]
        return not nb or v - max(nb) > SPIKE_KT

    def compare(self, now):
        """The app's gust (as of its last update) against the hour before that
        update in this recorder's readings. Two separate connections hear the
        Vesper a few ms apart, and the app takes in each reading one reading
        late (that's how its spike rule works), so it also counts as the same
        when it matches the hour without the newest reading, or the hour
        reaching 5 s further back."""
        a = self.app
        if a is None: return ["", "", "", "", "", "", "app not updating"]
        gust, gust_at, upd = a
        if gust is None or now - upd > 150: return ["", "", "", "", "", "", "app not updating"]
        allpts = self.window(upd - 3600 - 10, upd + 5)         # neighbours just outside count for spikes
        at = [v for (t, v) in allpts if gust_at is not None and abs(t - gust_at) <= 2]
        cells = [r1(gust), hms(gust_at) if gust_at else "", r1(max(at)) if at else ""]
        idx = [i for i, p in enumerate(allpts) if upd - 3600 <= p[0] <= upd]   # sensors.py keeps age <= 3600 s
        if not idx: return cells + ["", "", "", "no readings recorded in that hour"]
        spike = {i for i in range(len(allpts)) if self.is_spike(i, allpts)}
        def top(ix, skip_spikes=False):
            v = [allpts[i] for i in ix if not (skip_spikes and i in spike)]
            return max(v, key=lambda p: p[1]) if v else None
        wide = [i for i, p in enumerate(allpts) if upd - 3605 < p[0] <= upd]
        variants = (idx, idx[:-1], wide)
        hi, hi_ns = top(idx), top(idx, True)
        cells += [r1(hi[1]), hms(hi[0]), r1(hi_ns[1]) if hi_ns else ""]
        g = round(gust, 1)
        near = lambda p: p is not None and abs(g - round(p[1], 1)) < 0.05
        if any(near(top(v)) for v in variants): check = "same"
        elif any(near(top(v, True)) for v in variants): check = "same (the app ignored a lone spike)"
        elif upd - 3600 < self.started: check = "recorder started " + hms(self.started) + " - can't check this hour yet"
        else:                                   # against what the app's rule should give
            ref = round((hi_ns or hi)[1], 1)
            check = f"app higher by {g - ref:.1f}" if g > ref else f"app lower by {ref - g:.1f}"
        return cells + [check]

    def flush_minute(self):
        m = self.minute
        if m is None or m['n'] == 0: self.minute = None; return
        self.minute = None
        t = m['k'] * 60; dt = datetime.fromtimestamp(t)
        row = ",".join([dt.strftime("%Y-%m-%d %H:%M"), str(m['n']), str(m['rej']),
                        r1(m['sum'] / m['n']), r1(m['max'])] + self.compare(t + 60))
        self.append("minutes", dt.strftime("%Y-%m-%d"), MIN_HEADER, row)

    def tick(self, now):
        """Close the second and minute when time moves on, even with no data."""
        if self.sec is not None and int(now) != self.sec['k']: self.flush_second()
        if self.minute is not None and int(now // 60) != self.minute['k'] and (self.sec is None or self.sec['k'] // 60 != self.minute['k']):
            self.flush_minute()
        while self.hist and now - self.hist[0][0] > 3720: self.hist.popleft()
        if self.raw_f and now - self.raw_last_flush > 5:
            self.raw_f.flush(); self.raw_last_flush = now

    def check_disk(self):
        try:
            free = shutil.disk_usage(self.dir).free / 1048576
        except Exception:
            return
        off = free < MIN_FREE_MB
        if off != self.raw_off:
            log(f"{'stopping' if off else 'restarting'} the raw file: {free:.0f} MB free")
            self.raw_off = off


# ---- the database ---------------------------------------------------------------
def fs_req(method, url, body=None, auth=True, timeout=20):
    data = json.dumps(body).encode() if body is not None else None
    h = {"Content-Type": "application/json"}
    if auth: h.update(fs_auth())
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        txt = r.read()
        return json.loads(txt) if txt else {}


def rows_by_hour(path):
    """A day's CSV as {"<day> <hour>": [rows]}: complete lines only, no header."""
    out = {}
    try:
        with open(path) as f:
            txt = f.read()
    except FileNotFoundError:
        return out
    for l in txt.split("\n")[1:-1]:        # the last piece may be a half-written line
        out.setdefault(l[:13], []).append(l)
    return out


class Uploader(threading.Thread):
    """Reads the app's gust every 30 s; sends each hour's rows up every 5 min
    (minute rows) and 30 min (second rows), and in full once the hour is over;
    tidies up once a day. All network work is here, so the Vesper's thread
    never waits on the internet (that would put wrong times on readings)."""

    def __init__(self, rec):
        super().__init__(daemon=True)
        self.rec = rec
        self.state_path = os.path.join(rec.dir, "uploaded.json")
        try:
            with open(self.state_path) as f: self.done = json.load(f)
        except Exception:
            self.done = {}                     # hour key -> [minute rows, second rows] sent
        self.last = {"app": 0, "min": 0, "sec": 0, "tidy": 0}
        self.app_upd = None

    def save_state(self):
        tmp = self.state_path + ".tmp"
        with open(tmp, "w") as f: json.dump(self.done, f)
        os.replace(tmp, self.state_path)

    def read_app(self):
        url = (f"{FS}/telemetry/{VESSEL_ID}?mask.fieldPaths=gustKn&mask.fieldPaths=gustAt"
               f"&mask.fieldPaths=updatedAt")
        d = fs_req("GET", url, auth=False).get("fields", {})
        num = lambda k: (float(list(d[k].values())[0]) if k in d else None)
        g, ga, up = num("gustKn"), num("gustAt"), num("updatedAt")
        if up is not None:
            self.rec.app = (g, ga / 1000 if ga else None, up / 1000)

    def hours_to_send(self, now):
        """This hour and the last 24 that haven't gone up in full (catches up
        after the internet or the Pi was off). An hour is over 90 s after it
        ends, once its last minute is surely written."""
        out = []
        for h in range(0, 25):
            dt = datetime.fromtimestamp(now) - timedelta(hours=h)
            key = dt.strftime("%Y-%m-%d %H")
            end = dt.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
            over = now >= end.timestamp() + 90
            if not (over and len(self.done.get(key, [])) == 3):
                out.append((key, over))
        return out

    def send_hour(self, key, now, with_sec, over, files):
        day, hh = key.split(" ")
        for kind in ("minutes", "seconds"):
            if (kind, day) not in files: files[(kind, day)] = rows_by_hour(self.rec.path(kind, day))
        mins = files[("minutes", day)].get(key, [])
        secs = files[("seconds", day)].get(key, []) if with_sec or over else None
        sent = self.done.get(key, [0, 0])
        if len(mins) <= sent[0] and (secs is None or len(secs) <= sent[1]):
            if over: self.done[key] = [sent[0], sent[1], True]
            return False
        r = self.rec
        rate = tuple(r.rate)
        fields = {"day": {"stringValue": day}, "hour": {"integerValue": hh},
                  "updatedAt": {"integerValue": str(int(now * 1000))},
                  "min": {"stringValue": "\n".join(mins)}, "minRows": {"integerValue": str(len(mins))},
                  "minHeader": {"stringValue": MIN_HEADER}, "secHeader": {"stringValue": SEC_HEADER},
                  "startedAt": {"integerValue": str(int(r.started * 1000))},
                  "readingsPerSec": {"doubleValue": round(sum(rate) / len(rate), 2) if rate else 0.0}}
        if r.last_reading: fields["lastReadingAt"] = {"integerValue": str(int(r.last_reading * 1000))}
        rej = dict(r.rejected)
        if rej: fields["rejectedSinceStart"] = {"stringValue": ", ".join(f"{k} x{v}" for k, v in sorted(rej.items()))}
        if secs is not None:
            fields["sec"] = {"stringValue": "\n".join(secs)}; fields["secRows"] = {"integerValue": str(len(secs))}
        mask = "&".join("updateMask.fieldPaths=" + k for k in fields)
        fs_req("PATCH", f"{FS}/windlog/{VESSEL_ID}-{day}-{hh}?{mask}", {"fields": fields})
        self.done[key] = [len(mins), len(secs) if secs is not None else sent[1]] + ([True] if over else [])
        return True

    def tidy(self, now):
        """Older than KEEP_DAYS: delete the files here and the documents in the database."""
        cutoff = (datetime.fromtimestamp(now) - timedelta(days=KEEP_DAYS)).strftime("%Y-%m-%d")
        today = datetime.fromtimestamp(now).strftime("%Y-%m-%d")
        for p in glob.glob(os.path.join(self.rec.dir, "*-20??-??-??.csv*")):
            name = os.path.basename(p); day = name.split("-", 1)[1][:10]
            if day < cutoff: os.remove(p); log(f"deleted {name}")
            elif name.startswith("raw-") and name.endswith(".csv") and day < today:
                with open(p, "rb") as src, gzip.open(p + ".gz", "wb") as dst: shutil.copyfileobj(src, dst)
                os.remove(p); log(f"gzipped {name}")
        self.done = {k: v for k, v in self.done.items() if k[:10] >= cutoff}
        tok, gone = "", 0
        while True:
            url = f"{FS}/windlog?pageSize=300&mask.fieldPaths=day" + (f"&pageToken={tok}" if tok else "")
            d = fs_req("GET", url, auth=False)
            for doc in d.get("documents", []):
                day = doc.get("fields", {}).get("day", {}).get("stringValue", "")
                if doc["name"].rsplit("/", 1)[-1].startswith(VESSEL_ID + "-") and day and day < cutoff:
                    fs_req("DELETE", "https://firestore.googleapis.com/v1/" + doc["name"]); gone += 1
            tok = d.get("nextPageToken")
            if not tok: break
        if gone: log(f"deleted {gone} hours older than {cutoff} from the database")

    def step(self, now):
        if now - self.last["app"] >= 30:
            self.last["app"] = now
            try: self.read_app()
            except Exception as e: log(f"couldn't read the app's gust: {e}")
        if now - self.last["min"] >= 300:
            with_sec = now - self.last["sec"] >= 1800
            files, before = {}, json.dumps(self.done, sort_keys=True)
            try:
                for key, over in self.hours_to_send(now):
                    self.send_hour(key, now, with_sec, over, files)
                self.last["min"] = now
                if with_sec: self.last["sec"] = now
            except Exception as e:
                log(f"upload failed (will try again): {e}")
                self.last["min"] = now - 240          # again in a minute
            if json.dumps(self.done, sort_keys=True) != before: self.save_state()
        if now - self.last["tidy"] >= 86400 or (self.last["tidy"] and datetime.fromtimestamp(now).day != datetime.fromtimestamp(self.last["tidy"]).day):
            self.last["tidy"] = now
            self.rec.check_disk()
            try: self.tidy(now); self.save_state()
            except Exception as e: log(f"tidying failed (will try tomorrow): {e}")

    def run(self):
        self.last["min"] = time.time() - 240         # first upload a minute after starting
        while True:
            try: self.step(time.time())
            except Exception as e: log(f"uploader: {e}")
            time.sleep(5)


def run():
    log(f"windlog: {XB_HOST}:{XB_PORT} -> {DATA_DIR} and {PROJECT_ID}/windlog, keeping {KEEP_DAYS} days")
    rec = Recorder(DATA_DIR)
    rec.check_disk()
    Uploader(rec).start()
    while True:
        try:
            with socket.create_connection((XB_HOST, XB_PORT), timeout=10) as sock:
                sock.settimeout(1)
                log("connected to Vesper NMEA stream")
                buf, last_data = b"", time.time()
                while True:
                    try:
                        chunk = sock.recv(4096)
                        if not chunk: raise ConnectionError("stream closed")
                        now = time.time(); last_data = now
                        buf += chunk
                        while b"\n" in buf:
                            line, buf = buf.split(b"\n", 1)
                            rec.line(line.decode("ascii", "ignore"), now)
                    except socket.timeout:
                        pass
                    now = time.time()
                    rec.tick(now)
                    if now - last_data > STALL_SEC:
                        log(f"no NMEA for {int(now - last_data)}s - reconnecting")
                        break
        except Exception as e:
            log(f"connection error: {e} - retry in 10s")
            time.sleep(10)


if __name__ == "__main__":
    run()
