#!/usr/bin/env python3
"""
Harvest Watch - pre-built forecast maps
=======================================
Runs on GitHub Actions a few times a day (.github/workflows/wxmaps.yml).
Downloads the latest model runs straight from the agencies' open-data
buckets, cuts out a fixed region (Maine to the Caribbean and well offshore),
and writes small grayscale PNGs - one per variable per forecast step - that
the Harvest Watch app loads directly. Panning and zooming then never waits on
anything: the whole region is already there.

Sources (all free, no keys, no per-point limits):
  GFS, GFS-Wave  NOAA on AWS  noaa-gfs-bdp-pds
  HRRR           NOAA on AWS  noaa-hrrr-bdp-pds   (US waters, ~2 days)
  NAM            NOAA on AWS  noaa-nam-pds        (North America, 3.5 days)
  ECMWF, AIFS    ECMWF open data on AWS  ecmwf-forecasts
                 (else its Google Cloud copy, else data.ecmwf.int - see ecmwf_get)
  UKMO           Met Office open data on AWS  met-office-atmospheric-model-data
                 (global 10 km, one NetCDF file per field per step)
  ICON           DWD open data  opendata.dwd.de  (global 13 km, one bzip2'd
                 GRIB2 file per field per step, on ICON's triangular grid)
For GFS, HRRR, ECMWF and AIFS only the fields needed are fetched, using each
file's index and HTTP byte ranges. UKMO and ICON come a whole field at a time
(their files are worldwide), and are cut down to the region as they arrive.

Output (the folder given on the command line, published to GitHub Pages):
  index.json                     what is available, and from which run
  <model>/meta.json              grid, times, variables, packing
  <model>/<var>_<step>.png       8-bit grayscale; value = off + byte*step,
                                 255 = no data; row 0 is the SOUTH edge

Ocean currents come from NOAA's RTOFS (see build_current).

  python build_maps.py site              build everything
  python build_maps.py site gfs hrrr     build only these models
  (isobars/highs/lows for the Fronts view are added every run - see isobars.py)
"""
import sys, os, re, json, math, time, random, threading, datetime as dt, urllib.request, urllib.error, urllib.parse
from concurrent.futures import ThreadPoolExecutor
import numpy as np

REGION = (5.0, -100.0, 52.0, -40.0)          # south, west, north, east
HOURS = 120                                   # a run is used only once its first 5 days are out
EXT = 240                                     # and kept to 10 days where the model goes that far
# 3-hourly to 6 days, then 6-hourly to 10 days (the steps ECMWF publishes; GFS has at least these)
LONG = list(range(0, 145, 3)) + list(range(150, EXT + 1, 6))
UA = {"User-Agent": "harvest-watch-maps (github actions)"}

# value = off + byte * step (byte 255 = missing) - same packing as wxgrid.py
PACK = {
    "ws": (0.0, 0.5), "wd": (0.0, 360 / 254), "wg": (0.0, 0.5), "pr": (0.0, 0.1),
    "pa": (0.0, 1.0), "cc": (0.0, 0.4), "ps": (940.0, 0.5), "ta": (-20.0, 0.5),
    "ce": (0.0, 20.0), "wh": (0.0, 0.1), "wvd": (0.0, 360 / 254), "wp": (0.0, 0.1),
    "st": (20.0, 0.4),
    "cs": (0.0, 0.05), "cd": (0.0, 360 / 254),          # ocean current: knots, direction it flows TOWARD
}

# NOAA fields: key -> (GRIB short name, level text as in the .idx file)
NOAA_FIELDS = {
    "u": ("UGRD", "10 m above ground"), "v": ("VGRD", "10 m above ground"),
    "gust": ("GUST", "surface"), "prate": ("PRATE", "surface"),
    "tcc": ("TCDC", "entire atmosphere"), "msl": ("PRMSL", "mean sea level"),
    "t2": ("TMP", "2 m above ground"), "cape": ("CAPE", "surface"),
}
S3_GFS = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"
S3_ECMWF = "https://ecmwf-forecasts.s3.eu-central-1.amazonaws.com"
# The same files, byte for byte, in the places ECMWF publishes them. Tried in
# this order; the URLs in MODELS name the first and are moved to the others.
ECMWF_MIRRORS = [S3_ECMWF,
                 "https://storage.googleapis.com/ecmwf-open-data",
                 "https://data.ecmwf.int/forecasts"]

# UKMO: the Met Office global model, 10 km (0.14 x 0.094 deg), on AWS open data
# (Open Government Licence). One NetCDF file per field per step, named by its
# valid time: <run>/<valid>-PT<hhhh>H00M-<field>.nc, both as 20261213T1200Z.
# 00z and 12z go to 7 days (hourly, then 3-hourly, then 6-hourly); 06z and 18z
# stop at about 3 days, so only 00z and 12z are used. A run is complete about
# 6.5 h after its start.
S3_UKMO = "https://met-office-atmospheric-model-data.s3.eu-west-2.amazonaws.com/global-deterministic-10km"
UKMO_FIELDS = {"ws": "wind_speed_at_10m", "wd": "wind_direction_at_10m", "gust": "wind_gust_at_10m",
               "prate": "precipitation_rate", "tcc": "cloud_amount_of_total_cloud",
               "msl": "pressure_at_mean_sea_level", "t2": "temperature_at_screen_level",
               "cape": "CAPE_most_unstable_below_500hPa"}

def ukmo_url(d, h, f, field):
    run = dt.datetime.strptime(d, "%Y%m%d").replace(hour=h)
    vt = run + dt.timedelta(hours=f)
    return f"{S3_UKMO}/{run:%Y%m%dT%H%MZ}/{vt:%Y%m%dT%H%MZ}-PT{f:04d}H00M-{field}.nc"

# ICON: DWD's global ICON, 13 km, from opendata.dwd.de (only the last day or so
# of runs is kept there). One bzip2'd GRIB2 file per field per step, on ICON's
# triangular grid: the values come without positions, which are in the run's
# CLAT and CLON files. 00z and 12z go to 7.5 days, 06z and 18z to 5.
DWD_ICON = "https://opendata.dwd.de/weather/nwp/icon/grib"
ICON_FIELDS = {"u": "U_10M", "v": "V_10M", "gust": "VMAX_10M", "tp": "TOT_PREC", "tcc": "CLCT",
               "msl": "PMSL", "t2": "T_2M", "cape": "CAPE_ML"}

def icon_url(d, h, f, field):
    return (f"{DWD_ICON}/{h:02d}/{field.lower()}/"
            f"icon_global_icosahedral_single-level_{d}{h:02d}_{f:03d}_{field}.grib2.bz2")

def icon_grid_url(d, h, field):
    return (f"{DWD_ICON}/{h:02d}/{field.lower()}/"
            f"icon_global_icosahedral_time-invariant_{d}{h:02d}_{field}.grib2.bz2")

MODELS = {
    "gfs": dict(src="noaa", cycle=6, lag=3.5, res=0.25, steps=LONG,
                url=lambda d, h, f: f"{S3_GFS}/gfs.{d}/{h:02d}/atmos/gfs.t{h:02d}z.pgrb2.0p25.f{f:03d}",
                fields=dict(NOAA_FIELDS, sst=("TMP", "surface"), land=("LAND", "surface"))),
    "hrrr": dict(src="noaa", cycle=6, lag=1.5, res=0.1, steps=list(range(0, 49, 3)),
                 url=lambda d, h, f: f"https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{d}/conus/hrrr.t{h:02d}z.wrfsfcf{f:02d}.grib2",
                 fields=dict(NOAA_FIELDS, msl=("MSLMA", "mean sea level"))),
    "nam": dict(src="noaa", cycle=6, lag=2.0, res=0.1, steps=list(range(0, 85, 3)),
                url=lambda d, h, f: f"https://noaa-nam-pds.s3.amazonaws.com/nam.{d}/nam.t{h:02d}z.awphys{f:02d}.tm00.grib2",
                fields=NOAA_FIELDS),
    # ECMWF at 0.1 deg (~9 km, as PredictWind's map), published since Oct 2026
    # beside the 0.25 deg files, split into -sfc and -pl files; all the fields
    # used here are in -sfc. It comes out ~2 h after the 0.25 deg run (12z:
    # 0.25 at 19:34 UTC, 0.1 at 21:34 on 26 Nov 2026), so the 0.25 deg run is
    # used instead when it is newer or the 0.1 deg one can't be found ("alt").
    # Only 00z and 12z: their runs go to 15 days; 06z and 18z stop at 6.
    # Each 0.1 deg field is ~2-4 MB worldwide, ~1.2 GB per build in all.
    "ecmwf": dict(src="ecmwf", cycle=12, lag=8.0, res=0.1, steps=LONG,
                  url=lambda d, h, f: f"{S3_ECMWF}/{d}/{h:02d}z/ifs/0p1/oper/{d}{h:02d}0000-{f}h-oper-fc-sfc.grib2",
                  alt=dict(lag=7.0, res=0.25,
                           url=lambda d, h, f: f"{S3_ECMWF}/{d}/{h:02d}z/ifs/0p25/oper/{d}{h:02d}0000-{f}h-oper-fc.grib2"),
                  params={"u": "10u", "v": "10v", "gust": "10fg|10fg3|10fg6", "tp": "tp", "tcc": "tcc",
                          "msl": "msl", "t2": "2t", "cape": "mucape"}),
    "ukmo": dict(src="ukmo", cycle=12, lag=6.0, res=0.1, steps=[f for f in LONG if f <= 168],
                 url=lambda d, h, f: ukmo_url(d, h, f, UKMO_FIELDS["ws"]), fields=UKMO_FIELDS),
    "icon": dict(src="dwd", cycle=6, lag=3.0, res=0.125, steps=[f for f in LONG if f <= 180],
                 url=lambda d, h, f: icon_url(d, h, f, ICON_FIELDS["u"]), fields=ICON_FIELDS),
    "aifs": dict(src="ecmwf", cycle=6, lag=5.0, res=0.25, steps=list(range(0, EXT + 1, 6)),
                 url=lambda d, h, f: f"{S3_ECMWF}/{d}/{h:02d}z/aifs-single/0p25/oper/{d}{h:02d}0000-{f}h-oper-fc.grib2",
                 params={"u": "10u", "v": "10v", "tp": "tp", "tcc": "tcc", "msl": "msl", "t2": "2t"}),
    # Waves: NOAA's Atlantic grid (1/6 deg, ~18 km; 0-55 N, 100-50 W) where it
    # has a value, the global 0.25 deg grid elsewhere (east of 50 W, holes).
    "marine": dict(src="noaa", cycle=6, lag=4.0, res=1 / 6, steps=LONG,
                   url=lambda d, h, f: f"{S3_GFS}/gfs.{d}/{h:02d}/wave/gridded/gfswave.t{h:02d}z.global.0p25.f{f:03d}.grib2",
                   fine=lambda d, h, f: f"{S3_GFS}/gfs.{d}/{h:02d}/wave/gridded/gfswave.t{h:02d}z.atlocn.0p16.f{f:03d}.grib2",
                   fields={"hs": ("HTSGW", "surface"), "dir": ("DIRPW", "surface"), "per": ("PERPW", "surface")}),
}

# ---------------------------------------------------------------- HTTP
def get_once(url, rng=None, timeout=90):
    """One GET, optionally a byte range. Raises on any failure."""
    hdr = dict(UA)
    if rng: hdr["Range"] = f"bytes={rng[0]}-{rng[1] if rng[1] is not None else ''}"
    with urllib.request.urlopen(urllib.request.Request(url, headers=hdr), timeout=timeout) as r:
        return r.read()

def http(url, rng=None, tries=6):
    """GET, optionally a byte range. None if not published (403/404). A busy
    server (429 or 5xx) gets longer and longer waits, about a minute in all,
    before this gives up. (ECMWF files go through ecmwf_get instead.)"""
    last = None
    for k in range(tries):
        try:
            return get_once(url, rng)
        except urllib.error.HTTPError as e:
            if e.code in (403, 404): return None
            last = e
        except Exception as e:
            last = e
        if k + 1 < tries:
            time.sleep(min(30, 2 ** (k + 1)) * (0.75 + 0.5 * random.random()))
    raise RuntimeError(f"{url}: {last}")

# ---------------------------------------------------------------- ECMWF mirrors
# ECMWF's AWS bucket answers "503 Slow Down" when too many requests come from
# one place, and GitHub's runners share their addresses with everyone else's
# builds. On 26 Nov 2026 it refused every ECMWF and almost every AIFS request
# of a build for 35 minutes, and each step retried on its own the whole time.
# Now when a mirror says slow down, ALL requests leave it alone for a while
# (5 s, then 10, 20, 40, 60) and go to the next mirror meanwhile; a request is
# only held back when every mirror is waiting. After BUSY_LIMIT slow-downs in
# a row a mirror is dropped for the rest of that model. When every mirror has
# been dropped, the remaining steps fail at once instead of waiting.
BUSY_LIMIT = 6

class Mirror:
    def __init__(self, base):
        self.base, self.host = base, urllib.parse.urlsplit(base).netloc
        self.lock = threading.Lock()
        self.wait_until, self.busy, self.down, self.used, self.why = 0.0, 0, False, 0, ""

    def note_ok(self):
        with self.lock:
            self.busy, self.used = 0, self.used + 1

    def note_busy(self, why):
        with self.lock:
            if self.down or time.time() < self.wait_until:
                return                     # another request already reported this slow-down
            self.busy += 1; self.why = why
            if self.busy >= BUSY_LIMIT:
                self.down = True
                print(f"ecmwf mirrors: giving up on {self.host} for now ({why})", flush=True)
            else:
                self.wait_until = time.time() + min(60, 5 * 2 ** (self.busy - 1)) * (0.8 + 0.4 * random.random())

_mirrors = []

def ecmwf_reset():
    """Fresh mirror state for each model: a mirror that refused one may have recovered."""
    _mirrors[:] = [Mirror(b) for b in ECMWF_MIRRORS]

def ecmwf_summary(name):
    used = [f"{m.host} {m.used}" for m in _mirrors if m.used]
    down = [f"{m.host} ({m.why})" for m in _mirrors if m.down]
    print(f"{name}: requests answered by " + (", ".join(used) or "no mirror")
          + ("; refused by " + ", ".join(down) if down else ""), flush=True)

class AllMirrorsRefused(RuntimeError):
    pass

def ecmwf_get(url, rng=None):
    """Like http() for an ECMWF open-data URL (written with S3_ECMWF), trying
    each mirror in turn. None if the first mirror that answers says the file
    is not published (403/404)."""
    if not _mirrors: ecmwf_reset()
    path = url[len(S3_ECMWF):]
    while True:
        live = [m for m in _mirrors if not m.down]
        if not live: raise AllMirrorsRefused("every ECMWF mirror refused")
        now = time.time()
        ready = [m for m in live if m.wait_until <= now]
        if not ready:                      # all of them asked to slow down: wait for the first
            time.sleep(min(m.wait_until for m in live) - now); continue
        m = ready[0]                       # the first in the list that isn't backing off
        try:
            b = get_once(m.base + path, rng, timeout=60)
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                m.note_ok(); return None
            m.note_busy(f"HTTP {e.code}")
        except Exception as e:
            m.note_busy(type(e).__name__)
        else:
            m.note_ok(); return b

def exists(url):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA, method="HEAD"), timeout=30) as r:
            return r.status < 300
    except Exception:
        return False

# ---------------------------------------------------------------- indexes
def noaa_ranges(idx_text, wanted):
    """wanted: key -> (var, level). Returns key -> (start, end or None, sub).

    NCEP can pack several fields into one GRIB message - NAM and RAP put the
    two wind components together. The index then lists them as "17.1" and
    "17.2" at the SAME byte offset. Such a field is fetched as the whole
    message, and sub says which field inside it to read (0 = the first).
    (Taking the next line's offset as the end, as this used to, gave an
    impossible range for the first one; the server then sent the whole file
    and the wrong field was read as wind - NAM showed 127 kn everywhere.)"""
    lines = [l.split(":") for l in idx_text.strip().splitlines() if l.strip()]
    starts = [int(p[1]) if len(p) >= 5 else None for p in lines]
    out = {}
    for n, p in enumerate(lines):
        if len(p) < 5: continue
        start = starts[n]; var, lev = p[3], p[4]
        end = None
        for m in range(n + 1, len(lines)):         # the next message, past our own submessages
            if starts[m] is not None and starts[m] > start:
                end = starts[m] - 1; break
        sub = int(p[0].split(".")[1]) - 1 if "." in p[0] else 0
        for key, (wv, wl) in wanted.items():
            if key not in out and var == wv and (lev == wl or lev.startswith(wl)):
                out[key] = (start, end, sub)
    return out

def ecmwf_ranges(index_text, params):
    # A param may list other names it goes by, separated by "|" (ECMWF calls
    # the gust 10fg3 for steps to 144 h and 10fg6 after).
    want = {alt: k for k, p in params.items() for alt in p.split("|")}
    out = {}
    for line in index_text.strip().splitlines():
        try: j = json.loads(line)
        except Exception: continue
        if j.get("levtype") != "sfc": continue
        k = want.get(j.get("param"))
        if k and k not in out:
            out[k] = (int(j["_offset"]), int(j["_offset"]) + int(j["_length"]) - 1)
    return out

# ---------------------------------------------------------------- regridding
def target_grid(res, domain=None):
    s, w, n, e = REGION
    if domain:
        s, w, n, e = max(s, domain[0]), max(w, domain[1]), min(n, domain[2]), min(e, domain[3])
    lats = np.arange(math.ceil(s / res) * res, n + 1e-9, res)
    lons = np.arange(math.ceil(w / res) * res, e + 1e-9, res)
    return lats, lons

class Sampler:
    """Maps a GRIB message's values onto the target lat/lon grid."""
    def __init__(self, h, lats, lons):
        import eccodes as ec
        self.lats, self.lons = lats, lons
        self.kind = ec.codes_get(h, "gridType")
        self.rot = None
        if self.kind == "regular_ll":
            self.ni, self.nj = ec.codes_get(h, "Ni"), ec.codes_get(h, "Nj")
            la0 = ec.codes_get(h, "latitudeOfFirstGridPointInDegrees")
            lo0 = ec.codes_get(h, "longitudeOfFirstGridPointInDegrees")
            dla = ec.codes_get(h, "jDirectionIncrementInDegrees")
            dlo = ec.codes_get(h, "iDirectionIncrementInDegrees")
            if not ec.codes_get(h, "jScansPositively"): dla = -dla
            fj = (lats[:, None] - la0) / dla
            fi = ((lons[None, :] - lo0) % 360) / dlo
            self.j0 = np.floor(fj).astype(int); self.i0 = np.floor(fi).astype(int)
            self.tj = fj - self.j0; self.ti = fi - self.i0
            self.ok = (self.j0 >= 0) & (self.j0 + 1 < self.nj)
            self.j0 = np.clip(self.j0, 0, self.nj - 2)
            self.j0 = np.broadcast_to(self.j0, (len(lats), len(lons)))
            self.i0 = np.broadcast_to(self.i0, (len(lats), len(lons)))
            self.tj = np.broadcast_to(self.tj, (len(lats), len(lons)))
            self.ti = np.broadcast_to(self.ti, (len(lats), len(lons)))
            self.ok = np.broadcast_to(self.ok, (len(lats), len(lons)))
        else:
            # Projected grid (HRRR/NAM Lambert): nearest neighbour via a KD-tree.
            from scipy.spatial import cKDTree
            sla = np.asarray(ec.codes_get_array(h, "latitudes"))
            slo = np.asarray(ec.codes_get_array(h, "longitudes"))
            def xyz(la, lo):
                la, lo = np.radians(la), np.radians(lo)
                return np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)], -1)
            tree = cKDTree(xyz(sla, slo))
            TL, TO = np.meshgrid(lats, lons, indexing="ij")
            dist, idx = tree.query(xyz(TL.ravel(), TO.ravel()))
            dx_km = (ec.codes_get(h, "DxInMetres") if ec.codes_get(h, "DxInMetres") else 12000) / 1000
            self.idx = idx.reshape(TL.shape)
            self.ok = (dist * 6371.0).reshape(TL.shape) < dx_km * 1.5
            # Grid-relative winds -> earth-relative (NCEP Lambert convention).
            if ec.codes_get(h, "gridType") == "lambert":
                lov = ec.codes_get(h, "LoVInDegrees"); lat1 = ec.codes_get(h, "Latin1InDegrees")
                d = ((TO - lov + 180) % 360) - 180
                self.rot = np.radians(d) * math.sin(math.radians(lat1))

    def sample(self, h):
        import eccodes as ec
        vals = np.asarray(ec.codes_get_values(h), dtype=np.float64)
        if ec.codes_get(h, "bitmapPresent"):
            vals[vals == ec.codes_get(h, "missingValue")] = np.nan
        if self.kind == "regular_ll":
            v = vals.reshape(self.nj, self.ni)
            j0, i0, i1 = self.j0, self.i0 % self.ni, (self.i0 + 1) % self.ni
            a, b = v[j0, i0], v[j0, i1]; c, d = v[j0 + 1, i0], v[j0 + 1, i1]
            out = (a * (1 - self.ti) + b * self.ti) * (1 - self.tj) + (c * (1 - self.ti) + d * self.ti) * self.tj
        else:
            out = vals[self.idx]
        out = np.where(self.ok, out, np.nan)
        return out

def uv_relative_to_grid(h):
    import eccodes as ec
    try: return bool(ec.codes_get(h, "uvRelativeToGrid"))
    except Exception: return False

# ---------------------------------------------------------------- one step
class GribPart(bytes):
    """A whole GRIB message holding several fields, and which one is wanted."""
    sub = 0

def grib_handle(b):
    """eccodes handle for the wanted field: plain message bytes, or a GribPart."""
    import eccodes as ec
    sub = getattr(b, "sub", 0)
    if not sub: return ec.codes_new_from_message(bytes(b))
    import tempfile
    with tempfile.TemporaryFile() as fh:
        fh.write(b); fh.seek(0)
        ec.codes_grib_multi_support_on()
        try:
            h = None
            for _ in range(sub + 1):
                if h is not None: ec.codes_release(h)
                h = ec.codes_grib_new_from_file(fh)
                if h is None: return None
            return h
        finally:
            ec.codes_grib_multi_support_off()

def fetch_step(cfg, d, hh, f):
    """Returns key -> GRIB message bytes for one forecast step. A field that
    shares its message with others comes back as a GribPart (see noaa_ranges);
    read any of them with grib_handle()."""
    url = cfg["url"](d, hh, f)
    if cfg["src"] == "noaa":
        idx = http(url + ".idx")
        if not idx: return {}
        ranges = noaa_ranges(idx.decode("ascii", "ignore"), cfg["fields"])
    else:
        idx = ecmwf_get(url[:-len(".grib2")] + ".index")
        if not idx: return {}
        ranges = ecmwf_ranges(idx.decode("ascii", "ignore"), cfg["params"])
    get = ecmwf_get if cfg["src"] == "ecmwf" else http
    got, out = {}, {}
    for k, r in ranges.items():
        rng = (r[0], r[1])
        if rng[1] is not None and rng[1] < rng[0]: continue      # never ask for an impossible range
        if rng not in got: got[rng] = get(url, rng)              # U and V share one message: fetch it once
        b = got[rng]
        if b and len(r) > 2 and r[2]:
            b = GribPart(b); b.sub = r[2]
        out[k] = b
    return out

def fetch_steps(cfg, d, hh, steps, name):
    """fetch_step for every step, in parallel. A step that still fails after
    the retries is reported and comes back as None, rather than sinking the
    whole model (as one throttled AIFS file once did)."""
    refused = []
    def one(f):
        try:
            return f, fetch_step(cfg, d, hh, f)
        except AllMirrorsRefused:
            refused.append(f)
            return f, None
        except Exception as e:
            print(f"{name}: {f} h step failed: {e}", flush=True)
            return f, None
    with ThreadPoolExecutor(2 if cfg["src"] == "ecmwf" else 8) as pool:   # ECMWF's servers throttle sooner
        res = list(pool.map(one, steps))
    if refused:
        print(f"{name}: {len(refused)} steps not fetched, every mirror refused (from {min(refused)} h)", flush=True)
    return res

def pick_run(cfg):
    """Newest cycle whose first 5 days are already published. Steps past that
    are taken as far as they're out (see build_model); a run's last days are
    published last, and waiting for them would mean an older run."""
    now = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None) - dt.timedelta(hours=cfg["lag"])
    h = (now.hour // cfg["cycle"]) * cfg["cycle"]
    t = now.replace(hour=h, minute=0, second=0, microsecond=0)
    last = max(f for f in cfg["steps"] if f <= HOURS)
    for _ in range(6):
        d, hh = t.strftime("%Y%m%d"), t.hour
        u = cfg["url"](d, hh, last)
        if cfg["src"] == "noaa":
            if exists(u + ".idx"): return t
        elif cfg["src"] in ("ukmo", "dwd"):
            if exists(u): return t
        else:
            try:
                if ecmwf_get(u[:-len(".grib2")] + ".index", (0, 0)) is not None: return t
            except AllMirrorsRefused:
                return None
        t -= dt.timedelta(hours=cfg["cycle"])
    return None

# ---------------------------------------------------------------- build
# Plausible range of each stored value. Anything outside is a decoding fault
# (a missing-data marker or the wrong field read as numbers) and is stored as
# "no data", so a broken model shows blank instead of pinned to the top of
# the scale. Wind in knots, waves in feet, temperatures in deg F.
PLAUS = {"ws": (0, 200), "wg": (0, 250), "wd": (0, 360), "pr": (0, 500), "pa": (0, 3000),
         "cc": (0, 100), "ps": (850, 1090), "ta": (-80, 140), "ce": (0, 12000),
         "wh": (0, 100), "wvd": (0, 360), "wp": (0, 40), "st": (20, 110),
         "cs": (0, 10), "cd": (0, 360)}
_warned = set()

def quantize(a, key, model=""):
    off, step = PACK[key]
    a = np.asarray(a, dtype=np.float64)
    lo, hi = PLAUS.get(key, (-np.inf, np.inf))
    bad = np.isfinite(a) & ((a < lo - 1e-6) | (a > hi + 1e-6))
    if bad.any():
        if bad.mean() > 0.001 and (model, key) not in _warned:
            _warned.add((model, key))
            print(f"{model}: WARNING {key}: {bad.mean():.1%} of points outside {lo}..{hi}, stored as no data", flush=True)
        a = np.where(bad, np.nan, a)
    q = np.round((a - off) / step)
    q = np.clip(q, 0, 254)
    q[~np.isfinite(a)] = 255
    return q.astype(np.uint8)

def write_png(path, arr):
    from PIL import Image
    Image.fromarray(arr, mode="L").save(path, optimize=True)

def build_model(name, out_dir):
    import eccodes as ec
    cfg = MODELS[name]
    if cfg["src"] in ("ukmo", "dwd"):
        return _build_whole(name, cfg, out_dir)
    if cfg["src"] == "ecmwf":
        ecmwf_reset()
        try: return _build_model(name, cfg, out_dir)
        finally: ecmwf_summary(name)
    return _build_model(name, cfg, out_dir)

def _build_model(name, cfg, out_dir):
    import eccodes as ec
    run = pick_run(cfg)
    if cfg.get("alt"):
        acfg = dict(cfg, **cfg["alt"]); arun = pick_run(acfg)
        if arun is not None and (run is None or arun > run):
            print(f"{name}: {cfg['res']} deg run {'not found' if run is None else run.strftime('%Y%m%d %Hz')}"
                  f", using the newer {acfg['res']} deg one", flush=True)
            cfg, run = acfg, arun
    if run is None:
        print(f"{name}: no complete run found", flush=True); return None
    d, hh = run.strftime("%Y%m%d"), run.hour
    print(f"{name}: run {d} {hh:02d}z, {len(cfg['steps'])} steps", flush=True)
    domain = {"hrrr": (21.0, -100.0, 50.0, -60.0), "nam": (12.0, -100.0, 52.0, -50.0)}.get(name)
    lats, lons = target_grid(cfg["res"], domain)
    mdir = os.path.join(out_dir, name); os.makedirs(mdir, exist_ok=True)

    raw = fetch_steps(cfg, d, hh, cfg["steps"], name)

    sampler, times, written = None, [], set()
    acc, prev_tp, first_tp, prev_f = None, None, None, None
    gfs_sst = {}
    fine, fsampler = {}, None
    if cfg.get("fine"):
        for f, msgs in fetch_steps(dict(cfg, url=cfg["fine"]), d, hh, cfg["steps"], name + " (fine grid)"):
            fine[f] = msgs or {}
    if name == "marine":
        # Sea temperature comes from GFS surface temperature over water.
        gcfg = MODELS["gfs"]
        grun = pick_run(gcfg) or run
        gd, gh = grun.strftime("%Y%m%d"), grun.hour
        sub = dict(gcfg, fields={"sst": ("TMP", "surface"), "land": ("LAND", "surface")})
        for f, msgs in fetch_steps(sub, gd, gh, cfg["steps"], "marine (sea temperature)"):
            vt = grun + dt.timedelta(hours=f)
            gfs_sst[vt] = msgs

    for ti_out, (f, msgs) in enumerate(raw):
        vt = run + dt.timedelta(hours=f)
        if f > HOURS and not msgs: break                           # not out yet: stop, so there are no gaps
        if vt.replace(tzinfo=dt.timezone.utc).timestamp() < time.time() - 3 * 3600: continue   # already in the past
        if not msgs: continue
        H = {}
        for k, b in msgs.items():
            if b:
                h = grib_handle(b)
                if h is not None: H[k] = h
        if not H: continue
        if sampler is None:
            sampler = Sampler(next(iter(H.values())), lats, lons)
        S = {k: sampler.sample(h) for k, h in H.items()}
        for k, b in (fine.get(f) or {}).items():         # the finer grid wins wherever it has a value
            if not b or k not in S: continue
            hf = grib_handle(b)
            if hf is None: continue
            if fsampler is None: fsampler = Sampler(hf, lats, lons)
            a = fsampler.sample(hf); S[k] = np.where(np.isfinite(a), a, S[k]); ec.codes_release(hf)
        ti = len(times); times.append(int(vt.replace(tzinfo=dt.timezone.utc).timestamp()))
        o = {}
        if name == "marine":
            if "hs" in S: o["wh"] = S["hs"] * 3.28084
            if "dir" in S: o["wvd"] = S["dir"]
            if "per" in S: o["wp"] = S["per"]
            g = gfs_sst.get(vt) or {}
            if g.get("sst") and g.get("land"):
                hs_, hl_ = ec.codes_new_from_message(g["sst"]), ec.codes_new_from_message(g["land"])
                gs = Sampler(hs_, lats, lons)
                sst, land = gs.sample(hs_), gs.sample(hl_)
                o["st"] = np.where(land < 0.5, (sst - 273.15) * 9 / 5 + 32, np.nan)
                ec.codes_release(hs_); ec.codes_release(hl_)
        else:
            if "u" in S and "v" in S:
                u, v = S["u"], S["v"]
                if sampler.rot is not None and uv_relative_to_grid(H["u"]):
                    c, s_ = np.cos(sampler.rot), np.sin(sampler.rot)
                    u, v = c * u + s_ * v, -s_ * u + c * v
                o["ws"] = np.hypot(u, v) * 1.943844
                o["wd"] = (np.degrees(np.arctan2(-u, -v)) + 360) % 360
            if "gust" in S: o["wg"] = S["gust"] * 1.943844
            if "prate" in S:
                o["pr"] = S["prate"] * 3600.0
                hrs = 0 if prev_f is None else f - prev_f
                acc = (np.zeros_like(o["pr"]) if acc is None else acc + np.nan_to_num(o["pr"]) * hrs)
                o["pa"] = acc
            if "tp" in S:                                     # ECMWF: accumulated from t0
                # IFS gives it in metres; AIFS in kg m-2, which is already mm.
                # Read the file's own units (both used to be x1000, so AIFS rain was 1000x).
                tp = S["tp"] * (1000.0 if str(ec.codes_get(H["tp"], "units")).strip() == "m" else 1.0)
                if prev_tp is not None and f > prev_f:
                    o["pr"] = np.maximum(0, tp - prev_tp) / (f - prev_f)
                if first_tp is None: first_tp = tp
                o["pa"] = np.maximum(0, tp - first_tp)
                prev_tp = tp
            if "tcc" in S:
                c = S["tcc"]; o["cc"] = c * 100 if np.nanmax(c) <= 1.01 else c
            if "msl" in S: o["ps"] = S["msl"] / 100.0
            if "t2" in S: o["ta"] = (S["t2"] - 273.15) * 9 / 5 + 32
            if "cape" in S: o["ce"] = S["cape"]
        prev_f = f
        for k, a in o.items():
            write_png(os.path.join(mdir, f"{k}_{ti}.png"), quantize(a, k, name))
            written.add(k)
        for h in H.values(): ec.codes_release(h)

    if not times:
        print(f"{name}: nothing usable", flush=True); return None
    meta = {
        "model": name, "run": f"{d}{hh:02d}", "at": int(time.time() * 1000), "res": round(cfg["res"], 4),
        "bbox": [round(float(v), 6) for v in (lats[0], lons[0], lats[-1], lons[-1])],
        "nx": int(len(lons)), "ny": int(len(lats)), "times": times,
        "vars": {k: list(PACK[k]) for k in sorted(written)}, "ok": True, "pre": True,
    }
    with open(os.path.join(mdir, "meta.json"), "w") as fh: json.dump(meta, fh, separators=(",", ":"))
    print(f"{name}: {len(times)} steps, vars {sorted(written)}, grid {meta['nx']}x{meta['ny']} at {meta['res']} deg"
          + (f", fine grid for {sum(1 for x in fine.values() if x)} steps" if cfg.get("fine") else ""), flush=True)
    return {"run": meta["run"], "steps": len(times), "vars": sorted(written), "at": meta["at"], "bbox": meta["bbox"],
            "res": meta["res"]}

# ---------------------------------------------------------------- UKMO and ICON
# Their files hold a whole field worldwide, with no index to fetch just a part.
# So each file is read as it arrives, cut down to the region and put on the
# region's grid there and then; only that small piece is kept.
_EC_LOCK = threading.Lock()          # eccodes calls one at a time across the download threads

def bilinear(a, la, lo, lats, lons):
    """Values on a regular grid (a[lat, lon], la and lo evenly spaced, either
    way round) at every point of the lats x lons grid; NaN outside it."""
    dla, dlo = la[1] - la[0], lo[1] - lo[0]
    fj, fi = (lats - la[0]) / dla, (lons - lo[0]) / dlo
    j0 = np.clip(np.floor(fj).astype(int), 0, len(la) - 2)
    i0 = np.clip(np.floor(fi).astype(int), 0, len(lo) - 2)
    tj, ti = (fj - j0)[:, None], (fi - i0)[None, :]
    J, I = j0[:, None], i0[None, :]
    out = (a[J, I] * (1 - ti) + a[J, I + 1] * ti) * (1 - tj) + (a[J + 1, I] * (1 - ti) + a[J + 1, I + 1] * ti) * tj
    inside = ((fj >= 0) & (fj <= len(la) - 1))[:, None] & ((fi >= 0) & (fi <= len(lo) - 1))[None, :]
    return np.where(inside, out, np.nan)

class UkmoReader:
    """Met Office NetCDF (HDF5) files: one 2-D field on a regular lat/lon grid."""
    def __init__(self, lats, lons):
        self.lats, self.lons = lats, lons

    def field(self, url):
        """(values, latitudes, longitudes, units) for the region plus a margin, or None if not published."""
        b = http(url)
        if b is None: return None
        import io, h5py
        with h5py.File(io.BytesIO(b), "r") as nc:
            la = np.asarray(nc["latitude"][:], dtype=np.float64)
            lo = np.asarray(nc["longitude"][:], dtype=np.float64)
            ds = next(v for v in nc.values() if isinstance(v, h5py.Dataset) and v.shape == (len(la), len(lo)))
            # The rows and columns that cover the region, two cells over each edge.
            js = np.nonzero((la >= self.lats.min() - 0.3) & (la <= self.lats.max() + 0.3))[0]
            is_ = np.nonzero((lo >= self.lons.min() - 0.3) & (lo <= self.lons.max() + 0.3))[0]
            j0, j1, i0, i1 = js[0], js[-1] + 1, is_[0], is_[-1] + 1
            a = np.asarray(ds[j0:j1, i0:i1], dtype=np.float64)
            fill = ds.attrs.get("_FillValue")
            if fill is not None: a[a == np.asarray(fill).item()] = np.nan
            units = ds.attrs.get("units", b"")
            units = units.decode() if isinstance(units, bytes) else str(units)
        return a, la[j0:j1], lo[i0:i1], units

    def step(self, d, hh, f, fields):
        raw = {}
        for key, field in fields.items():
            r = self.field(ukmo_url(d, hh, f, field))
            if r is None:
                if key == "ws": return {}            # this step isn't out (yet)
                continue
            raw[key] = r
        S = {}
        if "ws" in raw and "wd" in raw:
            # Speed and the direction it blows FROM, as east and north components,
            # so that the averaging between grid points is done the right way.
            ws, la, lo, _ = raw.pop("ws"); wd = np.radians(raw.pop("wd")[0])
            S["u"] = bilinear(-ws * np.sin(wd), la, lo, self.lats, self.lons)
            S["v"] = bilinear(-ws * np.cos(wd), la, lo, self.lats, self.lons)
        for key, (a, la, lo, units) in raw.items():
            v = bilinear(a, la, lo, self.lats, self.lons)
            if key == "prate": v = v * (3.6e6 if units == "m s-1" else 3600.0)      # m/s of water (or kg m-2 s-1) -> mm/h
            if key == "tcc" and units in ("1", ""): v = v * 100.0                    # fraction -> percent
            S[key] = v
        return S

class IconReader:
    """DWD's ICON GRIB2 on the triangular grid: each target point takes the three
    nearest cell centres, weighted by how close they are."""
    def __init__(self, d, hh, lats, lons):
        from scipy.spatial import cKDTree
        self.lats, self.lons = lats, lons
        clat, clon = self._values(icon_grid_url(d, hh, "CLAT")), self._values(icon_grid_url(d, hh, "CLON"))
        if clat is None or clon is None:
            raise RuntimeError("ICON cell positions (CLAT/CLON) not found for " + f"{d} {hh:02d}z: "
                               + dwd_listing(f"{DWD_ICON}/{hh:02d}/"))
        if np.nanmax(np.abs(clat)) <= math.pi + 0.01:                # radians in some files
            clat, clon = np.degrees(clat), np.degrees(clon)
        clon = (clon + 180) % 360 - 180
        s, w, n, e = lats.min() - 1, lons.min() - 1, lats.max() + 1, lons.max() + 1
        self.sel = np.nonzero((clat >= s) & (clat <= n) & (clon >= w) & (clon <= e))[0]
        def xyz(la, lo):
            la, lo = np.radians(la), np.radians(lo)
            return np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)], -1)
        tree = cKDTree(xyz(clat[self.sel], clon[self.sel]))
        TL, TO = np.meshgrid(lats, lons, indexing="ij")
        dist, idx = tree.query(xyz(TL.ravel(), TO.ravel()), k=3)
        wt = 1.0 / np.maximum(dist, 1e-9)
        self.wt = wt / wt.sum(1, keepdims=True)
        self.gidx = self.sel[idx]                                   # into the whole worldwide field
        self.ok = (dist[:, 0] * 6371.0 < 20.0).reshape(TL.shape)    # cells are ~13 km apart
        self.shape = TL.shape
        print(f"icon: {len(clat)} cells worldwide, {len(self.sel)} around the region", flush=True)

    @staticmethod
    def _values(url):
        b = http(url)
        if b is None: return None
        import bz2
        b = bz2.decompress(b)
        import eccodes as ec
        with _EC_LOCK:
            h = ec.codes_new_from_message(b)
            try:
                vals = np.asarray(ec.codes_get_values(h), dtype=np.float64)
                if ec.codes_get(h, "bitmapPresent"):
                    vals[vals == ec.codes_get(h, "missingValue")] = np.nan
            finally:
                ec.codes_release(h)
        return vals

    def step(self, d, hh, f, fields):
        S = {}
        for key, field in fields.items():
            vals = self._values(icon_url(d, hh, f, field))
            if vals is None:
                if key == "u": return {}             # this step isn't out (yet)
                continue
            v = (vals[self.gidx] * self.wt).sum(1).reshape(self.shape)
            S[key] = np.where(self.ok, v, np.nan)
        return S

def dwd_listing(url, n=30):
    """The first entries of a DWD directory, to say what IS there when a file isn't."""
    try:
        t = get_once(url, timeout=30).decode("utf-8", "ignore")
    except urllib.error.HTTPError as e:
        return f"{url}: HTTP {e.code}"
    except Exception as e:
        return f"{url}: {e}"
    names = re.findall(r'href="([^"?/][^"]*)"', t)
    return url + " holds " + (", ".join(names[:n]) or "nothing: " + t[:200].replace("\n", " ")) + (" ..." if len(names) > n else "")

def _build_whole(name, cfg, out_dir):
    """UKMO and ICON: the same output as _build_model, from whole-field files."""
    run = pick_run(cfg)
    if run is None:
        print(f"{name}: no complete run found", flush=True)
        if cfg["src"] == "dwd":                  # say what the server does have
            for u in ("https://opendata.dwd.de/weather/nwp/v1/",):
                print(f"{name}: " + dwd_listing(u, 40), flush=True)
            try:                                # DWD's list of every file it serves
                import bz2
                log = bz2.decompress(get_once("https://opendata.dwd.de/weather/nwp/content.log.bz2", timeout=120)).decode("utf-8", "ignore").splitlines()
                print(f"{name}: content.log has {len(log)} lines; first: {log[:3]}", flush=True)
                models = sorted(set(l.split("/")[3] for l in log if l.startswith("./v1/m/")))
                print(f"{name}: models: {models}", flush=True)
                for mdl in [m for m in models if m in ("icon", "icon-global", "icon-glo") or m.startswith("icon") and "eps" not in m and "d2" not in m and "eu" not in m and "art" not in m]:
                    rows = [l for l in log if l.startswith(f"./v1/m/{mdl}/")]
                    pat = sorted(set(re.sub(r"\d", "9", l.split("|")[0]) for l in rows))
                    print(f"{name}: {mdl}: {len(rows)} files, {len(pat)} path shapes: {pat[:12]}", flush=True)
                    for prm in ("U_10M", "VMAX_10M", "TOT_PREC", "CLCT", "PMSL", "T_2M", "CAPE_ML", "CLAT", "CLON"):
                        r = [l for l in rows if f"/p/{prm}/" in l]
                        runs = sorted(set(l.split("/r/")[1].split("/")[0] for l in r)) if r else []
                        last = [l for l in r if runs and f"/r/{runs[-1]}/" in l]
                        steps = sorted(int(m.group(1)) for m in (re.search(r"PT(\d+)H", l) for l in last) if m)
                        print(f"{name}:   {prm}: runs {runs[-4:]}, newest has {len(steps)} steps {steps[:3]}..{steps[-3:]}, e.g. {last[:1]}", flush=True)
            except Exception as e:
                print(f"{name}: content.log: {e}", flush=True)
        return None
    d, hh = run.strftime("%Y%m%d"), run.hour
    print(f"{name}: run {d} {hh:02d}z, {len(cfg['steps'])} steps", flush=True)
    lats, lons = target_grid(cfg["res"])
    mdir = os.path.join(out_dir, name); os.makedirs(mdir, exist_ok=True)
    reader = UkmoReader(lats, lons) if cfg["src"] == "ukmo" else IconReader(d, hh, lats, lons)

    def one(f):
        vt = run + dt.timedelta(hours=f)
        if vt.replace(tzinfo=dt.timezone.utc).timestamp() < time.time() - 3 * 3600:
            return f, None                                         # already in the past: not even fetched
        try:
            return f, {k: v.astype(np.float32) for k, v in reader.step(d, hh, f, cfg["fields"]).items()}
        except Exception as e:
            print(f"{name}: {f} h step failed: {e}", flush=True)
            return f, None
    with ThreadPoolExecutor(6) as pool:
        raw = list(pool.map(one, cfg["steps"]))

    times, written = [], set()
    acc, prev_tp, first_tp, prev_f = None, None, None, None
    shown = False
    for f, S in raw:
        vt = run + dt.timedelta(hours=f)
        if f > HOURS and not S: break                              # not out yet: stop, so there are no gaps
        if not S: continue
        S = {k: v.astype(np.float64) for k, v in S.items()}
        ti = len(times); times.append(int(vt.replace(tzinfo=dt.timezone.utc).timestamp()))
        o = {}
        if "u" in S and "v" in S:
            o["ws"] = np.hypot(S["u"], S["v"]) * 1.943844
            o["wd"] = (np.degrees(np.arctan2(-S["u"], -S["v"])) + 360) % 360
        if "gust" in S: o["wg"] = S["gust"] * 1.943844
        if "prate" in S:                                          # UKMO: a rate (mm/h), added up over the steps
            o["pr"] = S["prate"]
            hrs = 0 if prev_f is None else f - prev_f
            acc = (np.zeros_like(o["pr"]) if acc is None else acc + np.nan_to_num(o["pr"]) * hrs)
            o["pa"] = acc
        if "tp" in S:                                             # ICON: mm since the run started
            tp = S["tp"]
            if prev_tp is not None and f > prev_f:
                o["pr"] = np.maximum(0, tp - prev_tp) / (f - prev_f)
            if first_tp is None: first_tp = tp
            o["pa"] = np.maximum(0, tp - first_tp)
            prev_tp = tp
        if "tcc" in S: o["cc"] = S["tcc"]                           # percent
        if "msl" in S: o["ps"] = S["msl"] / 100.0
        if "t2" in S: o["ta"] = (S["t2"] - 273.15) * 9 / 5 + 32
        if "cape" in S: o["ce"] = S["cape"]
        prev_f = f
        if not shown and "ws" in o:
            # One line to check against the forecast table: the first step at the boat's usual waters.
            j, i = int(np.argmin(np.abs(lats - 25.35))), int(np.argmin(np.abs(lons + 76.49)))
            bits = [f"{k} {o[k][j, i]:.1f}" for k in ("ws", "wd", "wg", "pr", "cc", "ps", "ta", "ce") if k in o]
            print(f"{name}: {vt:%d %b %H}z at 25.35N 76.49W: " + ", ".join(bits), flush=True)
            shown = True
        for k, a in o.items():
            write_png(os.path.join(mdir, f"{k}_{ti}.png"), quantize(a, k, name))
            written.add(k)

    if not times:
        print(f"{name}: nothing usable", flush=True); return None
    meta = {
        "model": name, "run": f"{d}{hh:02d}", "at": int(time.time() * 1000), "res": round(cfg["res"], 4),
        "bbox": [round(float(v), 6) for v in (lats[0], lons[0], lats[-1], lons[-1])],
        "nx": int(len(lons)), "ny": int(len(lats)), "times": times,
        "vars": {k: list(PACK[k]) for k in sorted(written)}, "ok": True, "pre": True,
    }
    with open(os.path.join(mdir, "meta.json"), "w") as fh: json.dump(meta, fh, separators=(",", ":"))
    print(f"{name}: {len(times)} steps, vars {sorted(written)}, grid {meta['nx']}x{meta['ny']} at {meta['res']} deg", flush=True)
    return {"run": meta["run"], "steps": len(times), "vars": sorted(written), "at": meta["at"], "bbox": meta["bbox"],
            "res": meta["res"]}

# ---------------------------------------------------------------- ocean currents
# NOAA Global RTOFS surface currents, from its Western Atlantic regional GRIB2
# files (10-44.7 N, 100-54 W, 0.08 deg; one run a day, 00z). RTOFS v3.0 renames
# the files (f024_west_atl_std.grb2 becomes f024.west_atl.std.grib2), so they
# are found from the day's file listing - AWS's, else NOMADS's - not guessed.
RT_AWS = "https://noaa-nws-rtofs-pds.s3.amazonaws.com"
RT_NOMADS = "https://nomads.ncep.noaa.gov/pub/data/nccf/com/rtofs/prod"
# Forecast files f024, f048, f072 (daily), plus the nowcast valid at the run time itself:
# n024 in v2.5, tm000 in v3.0. Either extension: .grb2 (v2.5) or .grib2 (v3.0).
RT_PAT = re.compile(r"rtofs_glo\.t00z\.(?:f(\d{3})|n024|tm000)[._]west_atl[._]std\.gri?b2$")
CURRENT = dict(res=0.1, domain=(10.0, -100.0, 44.6, -54.2), every=3)   # (the files themselves are daily)

def rtofs_files(day):
    """{forecast hour: url} for one day's Western Atlantic files, and where from."""
    found, token, names = {}, None, []
    for _ in range(30):                                   # S3 lists 1000 names a page
        q = f"{RT_AWS}/?list-type=2&prefix=rtofs.{day}/"
        if token: q += "&continuation-token=" + urllib.parse.quote(token, safe="")
        b = http(q)
        if not b: break
        t = b.decode("utf-8", "ignore")
        for k in re.findall(r"<Key>([^<]+)</Key>", t):
            names.append(k)
            m = RT_PAT.search(k)
            if m: found[int(m.group(1) or 0)] = f"{RT_AWS}/{k}"
        m = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", t)
        if not m: break
        token = m.group(1)
    if found: return found, "AWS"
    b = http(f"{RT_NOMADS}/rtofs.{day}/")
    if b:
        for n in set(re.findall(r'href="([^"?/]+)"', b.decode("utf-8", "ignore"))):
            names.append(n)
            m = RT_PAT.search(n)
            if m: found[int(m.group(1) or 0)] = f"{RT_NOMADS}/rtofs.{day}/{n}"
    if not found and names:                               # say what IS there, so a rename is easy to spot
        g = sorted({n.rsplit("/", 1)[-1] for n in names if n.endswith((".grb2", ".grib2"))})[:8]
        print(f"current: {day}: no Western Atlantic GRIB2 files; GRIB2 files listed include {g or 'none'}", flush=True)
    return found, "NOMADS"

def rtofs_uv(b):
    """eccodes handles (u, v) of the surface current in one RTOFS GRIB2 file."""
    import eccodes as ec, tempfile
    u = v = None
    with tempfile.TemporaryFile() as fh:
        fh.write(b); fh.seek(0)
        while True:
            h = ec.codes_grib_new_from_file(fh)
            if h is None: break
            try: key = (ec.codes_get(h, "discipline"), ec.codes_get(h, "parameterCategory"), ec.codes_get(h, "parameterNumber"))
            except Exception: key = None
            if key == (10, 1, 2) and u is None: u = h           # u-component of current (UOGRD)
            elif key == (10, 1, 3) and v is None: v = h         # v-component of current (VOGRD)
            else: ec.codes_release(h)
    return u, v

def ll_sample(h, lats, lons):
    """Bilinear from a regular lat/lon grid that may cover only part of the target;
    missing corners (land) are left out, and outside the grid is NaN."""
    import eccodes as ec
    ni, nj = ec.codes_get(h, "Ni"), ec.codes_get(h, "Nj")
    la0, lo0 = ec.codes_get(h, "latitudeOfFirstGridPointInDegrees"), ec.codes_get(h, "longitudeOfFirstGridPointInDegrees")
    dla, dlo = ec.codes_get(h, "jDirectionIncrementInDegrees"), ec.codes_get(h, "iDirectionIncrementInDegrees")
    if not ec.codes_get(h, "jScansPositively"): dla = -dla
    vals = np.asarray(ec.codes_get_values(h), dtype=np.float64)
    if ec.codes_get(h, "bitmapPresent"): vals[vals == ec.codes_get(h, "missingValue")] = np.nan
    a = vals.reshape(nj, ni)
    fj = np.broadcast_to(((lats - la0) / dla)[:, None], (len(lats), len(lons)))
    fi = np.broadcast_to((((lons - lo0) % 360) / dlo)[None, :], (len(lats), len(lons)))
    inside = (fj >= 0) & (fj <= nj - 1) & (fi >= 0) & (fi <= ni - 1)
    j0 = np.clip(np.floor(fj).astype(int), 0, nj - 2); i0 = np.clip(np.floor(fi).astype(int), 0, ni - 2)
    tj, ti = np.clip(fj - j0, 0, 1), np.clip(fi - i0, 0, 1)
    num = np.zeros(fj.shape); den = np.zeros(fj.shape)
    for dj, di, w in ((0, 0, (1 - tj) * (1 - ti)), (0, 1, (1 - tj) * ti), (1, 0, tj * (1 - ti)), (1, 1, tj * ti)):
        c = a[j0 + dj, i0 + di]; ok = np.isfinite(c)
        num += np.where(ok, c * w, 0); den += np.where(ok, w, 0)
    out = np.where(den > 0.25, num / np.maximum(den, 1e-9), np.nan)   # at least a quarter of the weight on water
    return np.where(inside, out, np.nan)

def build_current(out_dir):
    import eccodes as ec
    now = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)
    files = src = day = None
    for back in (0, 1, 2):                                # today's run if it's out far enough, else an earlier one
        d_ = (now - dt.timedelta(days=back)).strftime("%Y%m%d")
        f_, s_ = rtofs_files(d_)
        if f_ and max(f_) >= 24 + 24 * back: files, src, day = f_, s_, d_; break
    if not files:
        print("current: no RTOFS run found", flush=True); return None
    run = dt.datetime.strptime(day, "%Y%m%d")
    # Every step from the last one at or before now (so "now" is covered) to the end.
    ts = lambda f: (run + dt.timedelta(hours=f)).replace(tzinfo=dt.timezone.utc).timestamp()
    hours = [f for f in sorted(files) if f % CURRENT["every"] == 0 and f <= EXT]
    before = [f for f in hours if ts(f) <= time.time()]
    hours = [f for f in hours if ts(f) > time.time() or (before and f == before[-1])]
    print(f"current: RTOFS run {day} 00z from {src}, {len(hours)} steps to +{hours[-1] if hours else 0} h", flush=True)
    def get(f):
        try: return f, http(files[f])
        except Exception as e:
            print(f"current: {f} h failed: {e}", flush=True); return f, None
    with ThreadPoolExecutor(4) as pool:
        raw = list(pool.map(get, hours))
    lats, lons = target_grid(CURRENT["res"], CURRENT["domain"])
    mdir = os.path.join(out_dir, "current"); os.makedirs(mdir, exist_ok=True)
    times = []
    for f, b in raw:
        if not b:
            if times: break                               # stop at a hole, so the timeline has no gaps
            continue
        u, v = rtofs_uv(b)
        if u is None or v is None:
            for h in (u, v):
                if h is not None: ec.codes_release(h)
            if times: break
            continue
        U, V = ll_sample(u, lats, lons), ll_sample(v, lats, lons)
        ec.codes_release(u); ec.codes_release(v)
        ti = len(times); times.append(int((run + dt.timedelta(hours=f)).replace(tzinfo=dt.timezone.utc).timestamp()))
        write_png(os.path.join(mdir, f"cs_{ti}.png"), quantize(np.hypot(U, V) * 1.943844, "cs", "current"))
        write_png(os.path.join(mdir, f"cd_{ti}.png"), quantize((np.degrees(np.arctan2(U, V)) + 360) % 360, "cd", "current"))
    if not times:
        print("current: nothing usable", flush=True); return None
    meta = {"model": "current", "run": f"{day}00", "at": int(time.time() * 1000),
            "bbox": [float(lats[0]), float(lons[0]), float(lats[-1]), float(lons[-1])],
            "nx": int(len(lons)), "ny": int(len(lats)), "times": times,
            "vars": {k: list(PACK[k]) for k in ("cd", "cs")}, "ok": True, "pre": True, "source": "RTOFS " + src}
    with open(os.path.join(mdir, "meta.json"), "w") as fh: json.dump(meta, fh, separators=(",", ":"))
    print(f"current: {len(times)} steps, grid {meta['nx']}x{meta['ny']}", flush=True)
    return {"run": meta["run"], "steps": len(times), "vars": ["cd", "cs"], "at": meta["at"], "bbox": meta["bbox"]}

# ---------------------------------------------------------------- depth (for the router)
# NOAA ETOPO 2022 (15 arc-second relief) via CoastWatch ERDDAP, reduced to 1-arc-minute cells
# holding the SHALLOWEST depth found in each (so a narrow shoal isn't averaged away), in feet:
# 0 = land (ETOPO, plus netlify/land.png), 1-254 ft, 255 = deeper. Row 0 is the south edge.
# It hardly ever changes, so a copy already on the maps site is reused rather than rebuilt.
DEPTH = dict(box=(15.0, -82.0, 46.0, -60.0), tile=4.0, version=1)        # Maine to the Bahamas
ETOPO = "https://coastwatch.pfeg.noaa.gov/erddap/griddap/ETOPO_2022_v1_15s.nc"

def pages_base():
    r = os.environ.get("GITHUB_REPOSITORY", "sailingharvestmoon/HarvestWatch")
    owner, name = r.split("/", 1)
    return f"https://{owner.lower()}.github.io/{name}/"

def read_nc(b):
    """z, latitudes, longitudes from an ERDDAP .nc (classic netCDF) download."""
    import io
    from scipy.io import netcdf_file
    with netcdf_file(io.BytesIO(b), mmap=False) as nc:
        return (np.array(nc.variables["z"][:], dtype=np.float64), np.array(nc.variables["latitude"][:], dtype=np.float64),
                np.array(nc.variables["longitude"][:], dtype=np.float64))

def build_depth(out_dir):
    from PIL import Image
    s, w, n, e = DEPTH["box"]
    base = pages_base()
    try:
        old = json.loads((http(base + "depth.json") or b"null").decode())
    except Exception:
        old = None
    if old and old.get("version") == DEPTH["version"] and old.get("bbox") == [s, w, n, e]:
        png = http(base + "depth.png")
        if png:
            with open(os.path.join(out_dir, "depth.png"), "wb") as fh: fh.write(png)
            with open(os.path.join(out_dir, "depth.json"), "w") as fh: json.dump(old, fh, separators=(",", ":"))
            print(f"depth: reused the published map (built {old.get('built')})", flush=True)
            return old
    ny, nx = int(round((n - s) * 60)), int(round((e - w) * 60))
    out = np.full(ny * nx, 255, dtype=np.uint8)
    t, eps, tiles = DEPTH["tile"], 1e-6, []
    for la in np.arange(s, n, t):
        for lo in np.arange(w, e, t):
            tiles.append((la, min(la + t, n), lo, min(lo + t, e)))
    def get(tl):
        la0, la1, lo0, lo1 = tl
        q = f"z[({la0 + eps}):1:({la1 - eps})][({lo0 + eps}):1:({lo1 - eps})]"
        return tl, http(ETOPO + "?" + urllib.parse.quote(q, safe="()!*.'~-_"))
    done = 0
    with ThreadPoolExecutor(2) as pool:                    # ERDDAP is a shared server: two at a time
        for tl, b in pool.map(get, tiles):
            if not b:
                print(f"depth: tile {tl} not returned; no depth map this run", flush=True); return None
            z, lat, lon = read_nc(b)
            ft = np.where(z >= 0, 0.0, -z * 3.28084)            # height above sea level counts as land
            ft = np.where(np.isfinite(ft), np.clip(np.floor(ft), 0, 255), 255).astype(np.uint8)
            r = np.floor((lat - s) * 60).astype(int); c = np.floor((lon - w) * 60).astype(int)
            R, Cc = np.meshgrid(r, c, indexing="ij")
            ok = (R >= 0) & (R < ny) & (Cc >= 0) & (Cc < nx)
            np.minimum.at(out, (R[ok] * nx + Cc[ok]), ft[ok])   # the shallowest sample in each cell
            done += 1
    out = out.reshape(ny, nx)
    # Natural Earth land (the routing land map) counts as land too: it has the barrier islands.
    lp = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "netlify", "land.png")
    if os.path.exists(lp):
        L_ = np.array(Image.open(lp).convert("L")) > 127          # 1-minute cells from 5 N, 100 W; row 0 south
        r0, c0 = int(round((s - 5.0) * 60)), int(round((w + 100.0) * 60))
        sub = L_[r0:r0 + ny, c0:c0 + nx]
        out[:sub.shape[0], :sub.shape[1]][sub] = 0
    Image.fromarray(out, "L").save(os.path.join(out_dir, "depth.png"), optimize=True)
    meta = {"version": DEPTH["version"], "bbox": [s, w, n, e], "res": 1 / 60, "built": int(time.time()),
            "source": "NOAA ETOPO 2022 15 arc-second via CoastWatch ERDDAP; shallowest depth per 1-minute cell, feet; 0 land, 255 deeper than 254 ft"}
    with open(os.path.join(out_dir, "depth.json"), "w") as fh: json.dump(meta, fh, separators=(",", ":"))
    print(f"depth: built from {done} ETOPO tiles, grid {nx}x{ny}", flush=True)
    return meta

def newest(name):
    """(run 'YYYYMMDDHH', resolution) a build would use now, as _build_model picks it."""
    cfg = MODELS[name]
    run, res = pick_run(cfg), cfg["res"]
    if cfg.get("alt"):
        acfg = dict(cfg, **cfg["alt"])
        arun = pick_run(acfg)
        if arun is not None and (run is None or arun > run):
            run, res = arun, acfg["res"]
    return None if run is None else (run.strftime("%Y%m%d%H"), round(res, 4))


def check(models):
    """Is there anything newer than the published maps? The workflow runs this
    every hour (GitHub drops or delays many scheduled runs, so asking often is
    what keeps the maps fresh) and builds only when the answer is yes: a model
    with a newer run (or ECMWF's finer grid for the same run), or published
    maps over 12 hours old (that covers the daily currents too)."""
    try:
        old = json.loads((http(pages_base() + "index.json") or b"null").decode())
    except Exception:
        old = None
    if not old or not old.get("models"):
        return True, "no published maps"
    age = time.time() - old.get("generated", 0) / 1000
    if age > 12 * 3600:
        return True, "published maps are {:.0f} h old".format(age / 3600)
    for name in models:
        if name == "current":
            continue
        try:
            nw = newest(name)
        except Exception as e:
            print(f"{name}: check failed ({e})", flush=True)
            continue
        if nw is None:
            continue
        pub = old["models"].get(name)
        if not pub:
            return True, f"{name}: {nw[0]} available, not published"
        if nw[0] > str(pub.get("run")) or (nw[0] == str(pub.get("run")) and nw[1] < float(pub.get("res") or nw[1])):
            return True, f"{name}: {pub.get('run')} -> {nw[0]} at {nw[1]} deg"
    return False, "nothing newer than the published maps ({:.1f} h old)".format(age / 3600)


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--check":
        try:
            go, why = check(sys.argv[2:] or ["gfs", "ecmwf", "hrrr", "ukmo", "aifs", "icon", "marine"])
        except Exception as e:                      # when in doubt, build
            go, why = True, f"check failed ({e!r})"
        print(("build: " if go else "skip: ") + why, flush=True)
        if os.environ.get("GITHUB_OUTPUT"):
            with open(os.environ["GITHUB_OUTPUT"], "a") as fh:
                fh.write("skip={}\n".format("false" if go else "true"))
        return
    out = sys.argv[1] if len(sys.argv) > 1 else "site"
    # ECMWF and AIFS come from the same server: build others in between.
    # NAM left out: NOAA's NAM has had no new runs since 3 Nov 2026 (its config is kept above).
    only = sys.argv[2:] or ["gfs", "ecmwf", "hrrr", "ukmo", "aifs", "icon", "marine", "current"]
    os.makedirs(out, exist_ok=True)
    index = {"generated": int(time.time() * 1000), "region": REGION, "models": {}}
    for name in only:
        t0 = time.time()
        try:
            r = build_current(out) if name == "current" else build_model(name, out)
            if r: index["models"][name] = r
        except Exception as e:
            print(f"{name}: FAILED {e}", flush=True)
        print(f"{name}: {time.time() - t0:.0f} s", flush=True)
    t0 = time.time()
    try:
        d = build_depth(out)
        if d: index["depth"] = {"bbox": d["bbox"], "built": d["built"], "version": d["version"]}
    except Exception as e:
        print(f"depth: FAILED {e}", flush=True)
    print(f"depth: {time.time() - t0:.0f} s", flush=True)
    # Isobars + highs/lows for the Fronts view (see isobars.py). WPC's own
    # chart files can't be fetched from here - the app loads those itself.
    t0 = time.time()
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import isobars
        r = isobars.build(sys.modules[__name__], out)
        if r: index["iso"] = r
    except Exception as e:
        print(f"isobars: FAILED {e}", flush=True)
    print(f"isobars: {time.time() - t0:.0f} s", flush=True)
    with open(os.path.join(out, "index.json"), "w") as fh: json.dump(index, fh, separators=(",", ":"))
    # Tell GitHub Pages to publish the files as-is (no Jekyll processing).
    with open(os.path.join(out, ".nojekyll"), "w") as fh: fh.write("")
    print("built:", ", ".join(index["models"]) or "nothing", flush=True)
    if not index["models"]: sys.exit(1)

if __name__ == "__main__":
    main()
