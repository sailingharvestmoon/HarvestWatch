#!/usr/bin/env python3
"""
Harvest Moon polar builder.

Reads the CSVs written by polar_logger.py and produces a polar. The work is
mostly in deciding what to throw away:

  * motoring rows go - the switch's, the motoring found in the data, and any
    stretch marked Motoring in the app (and a stretch marked Sailing comes back)
  * anything not in steady state goes, because a boat accelerating out of a
    tack is not evidence about how fast the boat sails
  * what survives is binned by true wind speed and angle, and each cell takes
    a high percentile of the surviving boat speeds -- a polar should describe
    the boat sailed well, not sailed averagely

It also checks port against starboard. If the boat is consistently faster on one
tack, it isn't; the masthead unit is rotated.

    python3 polar_build.py
    python3 polar_build.py --since 2026-11-08      # just the passage
    python3 polar_build.py --percentile 70         # honest passage-planning
    python3 polar_build.py --json polar.json       # also a JSON copy (the logger
                                                   # uploads it for the app's router)
    python3 polar_build.py --drive polar_drive.json  # sailing/motoring for the logbook

Sailing or motoring, minute by minute, is decided here once and used twice:
by the polar, and by the logbook (logbook.py corrects each trip's sailing and
motoring time from the --drive file, where this differs from the switch).
"""

import argparse
import csv
import json
import time
import glob
import math
import os
import statistics
import sys
from collections import defaultdict

TWS_BINS = [6, 8, 10, 12, 14, 16, 20, 25]
TWA_BINS = [45, 52, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180]

# Estimated polar for the IP380, from design numbers: LWL 32 ft, 21,000 lb
# displacement, 42.9% ballast, 885 sq ft working sail, D/L 286, hull speed
# 7.58 kt, PHRF ~165. This is the prior. Cells you fill with real sailing
# replace it; cells you don't get rescaled by the bias your data reveals.
ESTIMATED = {
    6:  {45: 2.8, 52: 3.6, 60: 4.1, 70: 4.4, 80: 4.7, 90: 4.9, 100: 5.0,
         110: 4.9, 120: 4.7, 130: 4.4, 140: 4.1, 150: 3.7, 160: 3.4, 170: 3.1, 180: 3.0},
    8:  {45: 3.6, 52: 4.8, 60: 5.2, 70: 5.5, 80: 5.8, 90: 5.9, 100: 6.0,
         110: 5.9, 120: 5.7, 130: 5.4, 140: 5.0, 150: 4.6, 160: 4.2, 170: 3.9, 180: 3.8},
    10: {45: 4.3, 52: 5.5, 60: 5.9, 70: 6.1, 80: 6.4, 90: 6.5, 100: 6.6,
         110: 6.6, 120: 6.4, 130: 6.2, 140: 5.8, 150: 5.4, 160: 5.0, 170: 4.7, 180: 4.6},
    12: {45: 4.7, 52: 5.9, 60: 6.3, 70: 6.5, 80: 6.8, 90: 6.9, 100: 7.0,
         110: 7.0, 120: 6.9, 130: 6.7, 140: 6.4, 150: 6.0, 160: 5.6, 170: 5.3, 180: 5.2},
    14: {45: 5.0, 52: 6.2, 60: 6.5, 70: 6.7, 80: 7.0, 90: 7.1, 100: 7.2,
         110: 7.3, 120: 7.2, 130: 7.0, 140: 6.7, 150: 6.4, 160: 6.0, 170: 5.7, 180: 5.6},
    16: {45: 5.2, 52: 6.4, 60: 6.7, 70: 6.9, 80: 7.2, 90: 7.3, 100: 7.4,
         110: 7.5, 120: 7.4, 130: 7.3, 140: 7.0, 150: 6.7, 160: 6.4, 170: 6.1, 180: 6.0},
    20: {45: 5.3, 52: 6.5, 60: 6.8, 70: 7.1, 80: 7.4, 90: 7.5, 100: 7.6,
         110: 7.7, 120: 7.7, 130: 7.6, 140: 7.4, 150: 7.1, 160: 6.8, 170: 6.5, 180: 6.4},
    25: {45: 5.2, 52: 6.4, 60: 6.7, 70: 7.1, 80: 7.4, 90: 7.6, 100: 7.7,
         110: 7.8, 120: 7.8, 130: 7.7, 140: 7.5, 150: 7.3, 160: 7.0, 170: 6.7, 180: 6.6},
}


# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------

_EPOCH = {}
CACHE_V = 2                                # bump to make the cache be read afresh
_KEY_OK = __import__("re").compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d$").match   # a log line damaged by a power cut can hold anything


def minute_epoch(key):
    """'YYYY-MM-DDTHH:MM' (UTC) -> seconds, remembered."""
    e = _EPOCH.get(key)
    if e is None:
        from datetime import datetime, timezone
        e = _EPOCH[key] = int(datetime.strptime(key, "%Y-%m-%dT%H:%M").replace(tzinfo=timezone.utc).timestamp())
    return e


def minute_key(t):
    return time.strftime("%Y-%m-%dT%H:%M", time.gmtime(t))


def read_log(path, drop=None, rows=True, force=None):
    """One daily log file, read once, row by row (nothing big kept):
       mins  {minute: [n, stw sum, n, sog sum, n, tws sum, n, |twa| sum, n,
               |heel| sum, n, motoring rows, log-zero rows, moving rows]}
       aws   [readings, readings over 60 kn]
       cols  the sailing rows - state Sailing, engine off, every value there,
             minute not in `drop` - as parallel lists for segments(), or
             None when rows=False. Minutes in `force` (marked Sailing in the
             app where the switch said Motoring) count as sailing rows too."""
    mins, aws = {}, [0, 0]
    cols = {k: [] for k in ("t", "stw", "twa", "tws", "awa", "aws", "hdg")} if rows else None
    nan = float("nan")
    with open(path, newline="") as fh:
        for r in csv.DictReader(fh):
            st = r.get("state") or "sailing"
            if st == "anchored":
                continue
            utc = r.get("utc") or ""
            k = utc[:16]
            if not _KEY_OK(k):
                continue
            mot = st == "motoring" or (r.get("motoring") or "0") not in ("0", "")
            stw, sog, tws, twa = fnum(r.get("stw")), fnum(r.get("sog")), fnum(r.get("tws")), fnum(r.get("twa"))
            a = mins.get(k)
            if a is None:
                a = mins[k] = [0] * 14
            a[0] += 1
            for idx, v in ((1, stw), (3, sog), (5, tws), (7, twa), (9, fnum(r.get("heel")))):
                if v is not None:
                    a[idx] += abs(v) if idx in (7, 9) else v
                    a[idx + 1] += 1
            if mot:
                a[11] += 1
            if sog is not None and sog > 2:
                a[13] += 1
                if stw is not None and stw < 0.3:
                    a[12] += 1
            w = fnum(r.get("aws"))
            if w is not None:
                aws[0] += 1
                if w > 60:
                    aws[1] += 1
            if not rows or (drop and k in drop) or ((mot or st != "sailing") and not (force and k in force)):
                continue
            awa = fnum(r.get("awa"))
            if None in (stw, twa, tws, awa, w):
                continue
            try:
                sec = int(utc[17:19])
            except ValueError:
                sec = 0
            h = fnum(r.get("hdg_true"))
            cols["t"].append(minute_epoch(k) + sec)
            cols["stw"].append(stw); cols["twa"].append(twa); cols["tws"].append(tws)
            cols["awa"].append(awa); cols["aws"].append(w); cols["hdg"].append(nan if h is None else h)
    return mins, aws, cols


def circ_std(degrees):
    """Circular standard deviation, degrees. Handles the 359/001 wrap."""
    if len(degrees) < 2:
        return 0.0
    xs = sum(math.cos(math.radians(d)) for d in degrees) / len(degrees)
    ys = sum(math.sin(math.radians(d)) for d in degrees) / len(degrees)
    r = math.hypot(xs, ys)
    if r >= 1.0:
        return 0.0
    if r <= 1e-9:
        return 180.0
    return math.degrees(math.sqrt(-2.0 * math.log(r)))


def circ_mean(degrees):
    xs = sum(math.cos(math.radians(d)) for d in degrees) / len(degrees)
    ys = sum(math.sin(math.radians(d)) for d in degrees) / len(degrees)
    return math.degrees(math.atan2(ys, xs)) % 360.0


def segments(c, window, gates):
    """Steady windows (non-overlapping) in one day's sailing rows `c` (from
    read_log). Running sums make each test a handful of additions - the old
    version recomputed statistics for every window, which took the Pi most of
    half an hour over a season of logs.

    gates["mode"] "waves" (the default): the two halves of the window must
    agree - boat speed, wind angle, wind speed and heading averaged over each
    half - so the swing of the seas averages out while a tack, a shift or the
    boat speeding up or slowing down still fails; the spread within the window
    is only capped loosely. "strict": the spread itself must be small, which
    suits flat water but finds almost nothing offshore."""
    t, n, W = c["t"], len(c["t"]), window
    if n < W:
        return []
    half = W // 2
    waves = gates.get("mode", "waves") == "waves"

    def pre(vals):
        out, acc = [0.0], 0.0
        for v in vals:
            acc += v
            out.append(acc)
        return out
    at = [abs(x) for x in c["twa"]]
    P = {"a": pre(at), "a2": pre(x * x for x in at), "w": pre(c["tws"]), "w2": pre(x * x for x in c["tws"]),
         "s": pre(c["stw"]), "s2": pre(x * x for x in c["stw"]), "pos": pre(1.0 if x >= 0 else 0.0 for x in c["twa"]),
         "aa": pre(abs(x) for x in c["awa"]), "aws": pre(c["aws"])}
    hv = [h == h for h in c["hdg"]]
    P["hn"] = pre(1.0 if ok else 0.0 for ok in hv)
    P["hc"] = pre(math.cos(math.radians(h)) if ok else 0.0 for h, ok in zip(c["hdg"], hv))
    P["hs"] = pre(math.sin(math.radians(h)) if ok else 0.0 for h, ok in zip(c["hdg"], hv))
    S = lambda k, a, b: P[k][b] - P[k][a]
    mean = lambda k, a, b: S(k, a, b) / (b - a)
    sd = lambda k, a, b: math.sqrt(max(0.0, mean(k + "2", a, b) - mean(k, a, b) ** 2))

    def hstd(a, b):                               # circular spread of heading, degrees
        nh = S("hn", a, b)
        if nh < 2:
            return 0.0
        R = math.hypot(S("hc", a, b), S("hs", a, b)) / nh
        return 0.0 if R >= 1 else 180.0 if R <= 1e-9 else math.degrees(math.sqrt(-2.0 * math.log(R)))
    out, i = [], 0
    while i + W <= n:
        j, m = i + W, i + half
        if t[j - 1] - t[i] > W * 1.6:             # a gap in the log
            i += 1
            continue
        pos = S("pos", i, j)
        if 0 < pos < W:                           # tacked or gybed mid-window
            i += 1
            continue
        if waves:
            ok = (abs(mean("s", i, m) - mean("s", m, j)) <= gates["stw"] and abs(mean("a", i, m) - mean("a", m, j)) <= gates["twa"]
                  and abs(mean("w", i, m) - mean("w", m, j)) <= gates["tws"]
                  and sd("a", i, j) <= 15.0 and sd("s", i, j) <= 1.2 and sd("w", i, j) <= 4.0)
            if ok and S("hn", i, m) >= 2 and S("hn", m, j) >= 2:
                h1 = math.degrees(math.atan2(S("hs", i, m), S("hc", i, m)))
                h2 = math.degrees(math.atan2(S("hs", m, j), S("hc", m, j)))
                ok = abs((h1 - h2 + 180.0) % 360.0 - 180.0) <= gates["hdg"] and hstd(i, j) <= 15.0
        else:
            ok = sd("a", i, j) <= gates["twa"] and sd("w", i, j) <= gates["tws"] and sd("s", i, j) <= gates["stw"] and hstd(i, j) <= gates["hdg"]
        if ok and mean("s", i, j) < 0.8:          # not sailing: becalmed, or the log stuck
            ok = False
        if not ok:
            i += 1
            continue
        out.append({"twa": mean("a", i, j), "tws": mean("w", i, j), "stw": mean("s", i, j),
                    "awa": mean("aa", i, j), "aws": mean("aws", i, j), "tack": 1 if c["twa"][i] >= 0 else -1, "t": t[i]})
        i += W
    return out


def nearest(value, bins):
    return min(bins, key=lambda b: abs(b - value))


def bin_segments(segs, tol_tws=1.5, tol_twa=6.0):
    """Assign each segment to the nearest cell, rejecting loose matches."""
    cells = defaultdict(list)
    for s in segs:
        tws_b = nearest(s["tws"], TWS_BINS)
        twa_b = nearest(s["twa"], TWA_BINS)
        if abs(s["tws"] - tws_b) > tol_tws or abs(s["twa"] - twa_b) > tol_twa:
            continue
        cells[(tws_b, twa_b)].append(s)
    return cells


def percentile(values, pct):
    if not values:
        return None
    vs = sorted(values)
    if len(vs) == 1:
        return vs[0]
    k = (len(vs) - 1) * pct / 100.0
    lo, hi = math.floor(k), math.ceil(k)
    if lo == hi:
        return vs[int(k)]
    return vs[lo] * (hi - k) + vs[hi] * (k - lo)


# ---------------------------------------------------------------------------
# Reporting
# ---------------------------------------------------------------------------

def coverage_map(cells, min_samples):
    print("\nCoverage — steady segments per cell")
    print("  TWA:  " + "".join("{:>5}".format(a) for a in TWA_BINS))
    for tws in TWS_BINS:
        line = "  {:>3} kt".format(tws)
        for twa in TWA_BINS:
            n = len(cells.get((tws, twa), []))
            line += "{:>5}".format(n if n else ".")
        print(line)
    filled = sum(1 for c in cells.values() if len(c) >= min_samples)
    total = len(TWS_BINS) * len(TWA_BINS)
    print("  {}/{} cells at >={} segments ({:.0f}%)".format(
        filled, total, min_samples, 100.0 * filled / total))


def true_wind(awa, aws, stw):
    """Same conversion the logger does, so an offset can be re-applied here."""
    a = math.radians(awa)
    x = aws * math.cos(a) - stw
    y = aws * math.sin(a)
    return abs(math.degrees(math.atan2(y, x))), math.hypot(x, y)


def asymmetry(segs, offset):
    """Mean port-vs-starboard speed difference if the masthead were off by
    `offset` degrees. The true offset is the one that makes the boat
    symmetric, because real boats very nearly are."""
    cells = defaultdict(lambda: ([], []))
    for s in segs:
        # offset is signed in the boat frame; on port tack it flips
        awa = s["awa"] - offset * s["tack"]
        if awa <= 0 or awa >= 180:
            continue
        twa, tws = true_wind(awa, s["aws"], s["stw"])
        key = (nearest(tws, TWS_BINS), nearest(twa, TWA_BINS))
        if abs(tws - key[0]) > 1.5 or abs(twa - key[1]) > 6.0:
            continue
        cells[key][0 if s["tack"] > 0 else 1].append(s["stw"])
    diffs = []
    for stbd, port in cells.values():
        if len(stbd) >= 3 and len(port) >= 3:
            a, b = statistics.mean(stbd), statistics.mean(port)
            if a + b > 0.5:
                diffs.append(abs(a - b) / ((a + b) / 2))
    if len(diffs) < 3:
        return None, 0
    return statistics.mean(diffs) * 100, len(diffs)


def tack_check(segs, search=15.0):
    """Port vs starboard. Asymmetry means the masthead unit is rotated."""
    print("\nPort / starboard check")
    base, n = asymmetry(segs, 0.0)
    if base is None:
        print("  Not enough paired cells yet. Needs both tacks in the same")
        print("  conditions — sail a few deliberate tack-and-hold pairs.")
        return None
    print("  {} paired cells, mean tack-to-tack speed difference: {:.1f}%".format(n, base))
    if base < 1.5:
        print("  Symmetric. No masthead correction indicated.")
        return 0.0

    best, best_val = 0.0, base
    o = -search
    while o <= search + 1e-9:
        val, pairs = asymmetry(segs, o)
        if val is not None and pairs >= 3 and val < best_val:
            best, best_val = o, val
        o += 0.25
    if abs(best) < 0.25:
        print("  No offset in ±{:.0f}° improves it. Look at calibration of the".format(search))
        print("  speed log instead, or at a genuine sail-trim difference.")
        return 0.0
    print("  Solved: an offset of {:+.2f}° cuts that to {:.1f}%.".format(best, best_val))
    print("  Set AWA_OFFSET_DEG = {:+.2f} in polar_logger.py and rebuild.".format(best))
    print("  (Solved by searching for the offset that makes both tacks agree,")
    print("   not estimated from a rule of thumb.)")
    return best


def bias_vs_estimate(table):
    ratios = []
    for tws, row in table.items():
        for twa, val in row.items():
            if val and val[1] == "M":
                est = ESTIMATED[tws][twa]
                if est:
                    ratios.append(val[0] / est)
    if not ratios:
        return None
    return statistics.median(ratios)


# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------

def build_table(cells, min_samples, pct):
    table = {tws: {} for tws in TWS_BINS}
    for tws in TWS_BINS:
        for twa in TWA_BINS:
            segs = cells.get((tws, twa), [])
            if len(segs) >= min_samples:
                table[tws][twa] = (percentile([s["stw"] for s in segs], pct), "M")
            else:
                table[tws][twa] = None
    return table


def fill_from_estimate(table, ratio):
    scale = ratio or 1.0
    for tws in TWS_BINS:
        for twa in TWA_BINS:
            if table[tws][twa] is None:
                table[tws][twa] = (ESTIMATED[tws][twa] * scale, "e")
    return table


def write_pol(table, path):
    with open(path, "w") as fh:
        fh.write("twa/tws\t" + "\t".join(str(w) for w in TWS_BINS) + "\n")
        for twa in TWA_BINS:
            fh.write(str(twa))
            for tws in TWS_BINS:
                fh.write("\t{:.2f}".format(table[tws][twa][0]))
            fh.write("\n")


def print_table(table):
    print("\nPolar (M = measured, e = estimated)")
    print("  TWA " + "".join("{:>9}".format(str(w) + "kt") for w in TWS_BINS))
    for twa in TWA_BINS:
        line = "  {:>3}".format(twa)
        for tws in TWS_BINS:
            val, src = table[tws][twa]
            line += "{:>8.2f}{}".format(val, src)
        print(line)


def best_vmg(table):
    print("\nBest VMG angles")
    print("  TWS    beat      up-VMG      run     down-VMG")
    for tws in TWS_BINS:
        up = max(((twa, table[tws][twa][0] * math.cos(math.radians(twa)))
                  for twa in TWA_BINS if twa <= 90), key=lambda x: x[1])
        dn = max(((twa, -table[tws][twa][0] * math.cos(math.radians(twa)))
                  for twa in TWA_BINS if twa >= 90), key=lambda x: x[1])
        print("  {:>3}   {:>4}°   {:>6.2f} kt   {:>4}°   {:>6.2f} kt".format(
            tws, up[0], up[1], dn[0], dn[1]))


def fnum(v):
    try:
        return float(v) if v not in (None, "") else None
    except ValueError:
        return None


def design_speed(tws, twa):
    """The design estimate at any wind, interpolated (scaled down below 6 kn)."""
    twa = min(180.0, max(45.0, twa))
    k = 1.0
    if tws < TWS_BINS[0]:
        k, tws = max(tws, 0.0) / TWS_BINS[0], TWS_BINS[0]
    tws = min(tws, TWS_BINS[-1])

    def br(arr, x):
        for j in range(len(arr) - 1):
            if arr[j] <= x <= arr[j + 1]:
                return j, (x - arr[j]) / float(arr[j + 1] - arr[j])
        return len(arr) - 2, 1.0
    i, a = br(TWS_BINS, tws)
    j, b = br(TWA_BINS, twa)
    E, w0, w1, t0, t1 = ESTIMATED, TWS_BINS[i], TWS_BINS[i + 1], TWA_BINS[j], TWA_BINS[j + 1]
    r0 = E[w0][t0] + (E[w0][t1] - E[w0][t0]) * b
    r1 = E[w1][t0] + (E[w1][t1] - E[w1][t0]) * b
    return k * (r0 + (r1 - r0) * a)


def in_ranges(key, ranges):
    return any(a <= key <= b for a, b in ranges)


def classify(M, raw, exclude=(), cuts=(), keeps=(), learn_from=None, motor=()):
    """Every logged minute (M: minute aggregates from read_log, all days),
       averaged, with three calls on it.

       g, the Pi's own call, before any choice made in the app:
         m  motoring by the switch (the frame's button, the app, or the engine's rpm)
         z  the speed log read zero while the boat was moving
         r  not moving: at anchor or moored with the state left on Sailing
            (under 0.6 kn both over the ground and through the water)
         a  motoring found in the data: pointing higher than the boat can sail
            (true wind angle under 38 deg) or faster than it can sail in that
            wind (35% and 1.2 kn over the design polar, under 14 kn of wind);
            three minutes or more, gaps of up to four minutes joined
         s  sailing
       d, how the boat was driven - what the logbook counts: g, except
         y  marked Motoring in the app ('motor')
         k  marked Sailing in the app ('keeps') over an m or an a
       f, what the polar makes of it:
         x  the whole day left out in the app      c  cut in the app
         otherwise d, with k as s; u is added later for the steady minutes used.
       Days left out and cuts are the polar's business only: they don't change
       sailing or motoring. raw: {day: [aws readings, over 60 kn]}.
       Returns (minutes, days)."""
    keys = sorted(k for k in M if _KEY_OK(k))
    V = []
    for k in keys:
        a = M[k]
        avg = lambda i: a[i] / a[i + 1] if a[i + 1] else None
        V.append({"k": k, "t": minute_epoch(k), "n": a[0], "nm": a[11],
                  "stw": avg(1), "sog": avg(3), "tws": avg(5), "twa": avg(7), "heel": avg(9),
                  "mot": a[11] * 2 >= a[0], "zero": a[13] >= 10 and a[12] * 2 >= a[13]})
    # motoring found in the data
    A = []
    for v in V:
        stw, twa, tws = v["stw"], v["twa"], v["tws"]
        hit = False
        if stw is not None and twa is not None and stw >= 2.5:
            if twa < 38:
                hit = True
            elif tws is not None and tws < 14:
                d = design_speed(tws, twa)
                hit = stw >= max(1.35 * d, d + 1.2)
        A.append(hit)
    n = len(V)
    run_ok = lambda i, j: V[j]["t"] - V[i]["t"] == (j - i) * 60      # no gap in the log between
    last = None
    for i in range(n):                                               # join gaps of up to 4 minutes
        if A[i]:
            if last is not None and 1 < i - last <= 5 and run_ok(last, i):
                for j in range(last + 1, i):
                    A[j] = True
            last = i
    i = 0
    while i < n:                                                     # drop runs under 3 minutes
        if not A[i]:
            i += 1
            continue
        j = i
        while j + 1 < n and A[j + 1] and run_ok(j, j + 1):
            j += 1
        if j - i + 1 < 3:
            for q in range(i, j + 1):
                A[q] = False
        i = j + 1
    for v, auto in zip(V, A):
        k = v["k"]
        still = (v["sog"] is not None and v["sog"] < 0.6) and (v["stw"] is None or v["stw"] < 0.6)
        g = v["g"] = "m" if v["mot"] else "z" if v["zero"] else "r" if still else "a" if auto else "s"
        d = v["d"] = "y" if in_ranges(k, motor) else "k" if g in "ma" and in_ranges(k, keeps) else g
        v["f"] = "x" if k[:10] in exclude else "c" if in_ranges(k, cuts) else "s" if d == "k" else d
    mins = {v["k"]: v for v in V}
    by_day = {}
    for v in V:
        by_day.setdefault(v["k"][:10], []).append(v)
    days = []
    for day in sorted(by_day):
        L = by_day[day]
        cnt = {f: sum(1 for v in L if v["d"] == f) for f in "smazrky"}
        cnt["c"] = sum(1 for v in L if v["f"] == "c")
        moving = [v for v in L if v["sog"] is not None and v["sog"] > 2]
        flags = []
        zero = sum(1 for v in moving if v["zero"])
        if len(moving) >= 5 and zero > 0.1 * len(moving):
            flags.append("Water speed read zero for {:.0f}% of the time the boat was moving: paddlewheel fouled or not turning.".format(100.0 * zero / len(moving)))
        rs = [v["stw"] / v["sog"] for v in moving if v["sog"] > 3 and v["stw"] and v["stw"] > 0.5]
        ratio = statistics.median(rs) if len(rs) >= 20 else None
        if ratio and (ratio < 0.85 or ratio > 1.15):
            flags.append("Water speed averaged {:.0f}% {} GPS speed: check the log's calibration (or it was a day of strong current).".format(
                abs(ratio - 1) * 100, "below" if ratio < 1 else "above"))
        tws = sorted(v["tws"] for v in L if v["tws"] is not None)
        top = tws[min(len(tws) - 1, int(len(tws) * 0.99))] if tws else None
        if top and top > 45:
            flags.append("True wind up to {:.0f} kn: check the wind sensor (or there was a squall).".format(top))
        rd = raw.get(day, [0, 0])
        if rd[0] >= 300 and rd[1] > 0.01 * rd[0]:
            flags.append("Apparent wind over 60 kn in {:.1f}% of readings: sensor glitches.".format(100.0 * rd[1] / rd[0]))
        # sail_h, motor_h, auto_h, you_h: how the boat was driven, days left out and cuts
        # included (what the logbook counts); cut_h: the polar's cuts
        h = lambda m: round(m / 60.0, 2)
        days.append({"day": day, "sail_h": h(cnt["s"] + cnt["k"] + cnt["z"]), "motor_h": h(cnt["m"]),
                     "auto_h": h(cnt["a"]), "you_h": h(cnt["y"]), "kept_h": h(cnt["k"]),
                     "cut_h": h(cnt["c"]), "zero_h": h(cnt["z"]), "still_h": h(cnt["r"]),
                     "logged_h": round(len(L) / 60.0, 1), "ratio": round(ratio, 3) if ratio else None,
                     "tws_med": round(statistics.median(tws), 1) if tws else None, "tws_top": round(top, 1) if top else None,
                     "flags": flags, "excluded": day in exclude, "before": bool(learn_from and day < learn_from)})
    return mins, days


def write_days(mins, days, folder):
    """One small file a day for the app's timeline: every minute's averages and flag."""
    os.makedirs(folder, exist_ok=True)
    by_day = {}
    for v in mins.values():
        by_day.setdefault(v["k"][:10], []).append(v)
    for day, L in by_day.items():
        L.sort(key=lambda v: v["t"])
        r1 = lambda x: None if x is None else round(x, 1)
        d = {"day": day, "start": L[0]["t"], "t": [(v["t"] - L[0]["t"]) // 60 for v in L],
             "stw": [r1(v["stw"]) for v in L], "sog": [r1(v["sog"]) for v in L], "tws": [r1(v["tws"]) for v in L],
             "twa": [None if v["twa"] is None else round(v["twa"]) for v in L], "heel": [r1(v["heel"]) for v in L],
             # f: the polar's flag per minute; g: the Pi's own call, before the app's
             # choices, so the app can show a change before it's saved
             "f": "".join(v["f"] for v in L), "g": "".join(v["g"] for v in L)}
        tmp = os.path.join(folder, day + ".json.tmp")
        with open(tmp, "w") as fh:
            json.dump(d, fh, separators=(",", ":"))
        os.replace(tmp, os.path.join(folder, day + ".json"))


def write_drive(mins, path):
    """For the logbook: every minute where how the boat was driven differs from what
    the switch logged, {minute (UTC): ["m" or "s", seconds the switch had the
    other way]} - motoring found in the data or marked in the app, and sailing
    marked in the app where the switch said motoring."""
    fix = {}
    for k, v in mins.items():
        d = v["d"]
        if d in "ya":
            n = v["n"] - v["nm"]                # seconds the switch called sailing
            if n > 0:
                fix[k] = ["m", n]
        elif d == "k" and v["nm"] > 0:          # seconds the switch called motoring
            fix[k] = ["s", v["nm"]]
    write_json(path, {"v": 1, "fix": dict(sorted(fix.items()))})
    return fix


def write_json(path, obj):
    """Atomic JSON write (the logger may be uploading the last copy)."""
    obj = dict(obj, at=int(time.time() * 1000))
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(obj, fh)
    os.replace(tmp, path)


def main():
    p = argparse.ArgumentParser(description="Build a polar from logged data")
    p.add_argument("--log-dir", default="~/polar_logs")
    p.add_argument("--out", default="harvest_moon_measured.pol")
    p.add_argument("--since", help="YYYY-MM-DD")
    p.add_argument("--until", help="YYYY-MM-DD")
    p.add_argument("--window", type=int, default=60,
                   help="steady-state window, seconds (don't go below ~30)")
    p.add_argument("--percentile", type=float, default=85)
    p.add_argument("--min-samples", type=int, default=8,
                   help="segments needed before a cell counts as measured")
    p.add_argument("--steady", choices=["waves", "strict"], default="waves",
                   help="waves: the two halves of each minute must agree (seas average out); strict: little spread at all")
    p.add_argument("--gate-twa", type=float, help="deg (waves: 6 between halves; strict: 5 spread)")
    p.add_argument("--gate-tws", type=float, help="kn (waves: 2.0; strict: 1.5)")
    p.add_argument("--gate-stw", type=float, help="kn (waves: 0.4; strict: 0.25)")
    p.add_argument("--gate-hdg", type=float, help="deg (waves: 6; strict: 5)")
    p.add_argument("--offset-search", type=float, default=15.0,
                   help="range of masthead offsets to search, degrees")
    p.add_argument("--apply-offset", action="store_true",
                   help="rebuild using the solved offset instead of just reporting it")
    p.add_argument("--json", help="also write the table as JSON here (for the app)")
    p.add_argument("--exclude", default="", help="days to leave out, YYYY-MM-DD,YYYY-MM-DD (picked in the app)")
    p.add_argument("--cfg", help="the app's choices as JSON: {exclude: [day], cuts: [[from, to]], keeps: [[from, to]] (marked Sailing), "
                                 "motor: [[from, to]] (marked Motoring)}, minutes as YYYY-MM-DDTHH:MM UTC")
    p.add_argument("--drive", help="write, for the logbook, the minutes where sailing or motoring differs from the switch")
    p.add_argument("--days-dir", help="write each day's minute-by-minute timeline here (for the app)")
    p.add_argument("--cache", help="keep each day's results here so a rebuild only reads days that changed")
    p.add_argument("--learn-from", help="YYYY-MM-DD: learn only from this day on (e.g. after a change to the boat); "
                                        "earlier days still get their timelines but aren't used")
    args = p.parse_args()
    exclude = set(d.strip() for d in args.exclude.split(",") if d.strip())
    cuts, keeps, motor = [], [], []
    if args.cfg and os.path.exists(args.cfg):
        with open(args.cfg) as fh:
            c = json.load(fh)
        exclude |= set(c.get("exclude") or [])
        cuts = [tuple(x) for x in c.get("cuts") or [] if len(x) == 2]
        keeps = [tuple(x) for x in c.get("keeps") or [] if len(x) == 2]
        motor = [tuple(x) for x in c.get("motor") or [] if len(x) == 2]

    dflt = {"waves": (6.0, 2.0, 0.4, 6.0), "strict": (5.0, 1.5, 0.25, 5.0)}[args.steady]
    gates = {"mode": args.steady,
             "twa": dflt[0] if args.gate_twa is None else args.gate_twa, "tws": dflt[1] if args.gate_tws is None else args.gate_tws,
             "stw": dflt[2] if args.gate_stw is None else args.gate_stw, "hdg": dflt[3] if args.gate_hdg is None else args.gate_hdg}
    t_start = time.time()
    paths = sorted(p_ for p_ in glob.glob(os.path.join(os.path.expanduser(args.log_dir), "polar_*.csv"))
                   if not ((args.since and os.path.basename(p_)[6:16] < args.since) or (args.until and os.path.basename(p_)[6:16] > args.until)))
    if not paths:
        print("No logs in {}. Nothing to build.".format(args.log_dir))
        if args.json:
            write_json(args.json, {"hours": 0, "status": "No sailing logged yet."})
        if args.drive:
            write_json(args.drive, {"v": 1, "fix": {}})
        return 1
    # A file's results are kept (args.cache) with its size and time; only new
    # or changed files are read again, and a file's steady minutes only when
    # the minutes left out of it change.
    cache = os.path.expanduser(args.cache) if args.cache else None
    if cache:
        os.makedirs(cache, exist_ok=True)
    gkey = json.dumps(gates, sort_keys=True) + str(args.window) + "segs-v2"   # bump with any change to segments()

    def cfile(path):
        return os.path.join(cache, os.path.basename(path) + ".json") if cache else None

    def sig(path):
        st_ = os.stat(path)
        return [st_.st_size, int(st_.st_mtime)]
    C, M, raw = {}, {}, {}
    for path in paths:                                   # pass 1: every minute's averages
        c = None
        if cache and os.path.exists(cfile(path)):
            try:
                with open(cfile(path)) as fh:
                    c = json.load(fh)
                if c.get("sig") != sig(path) or c.get("v") != CACHE_V:
                    c = None
            except (OSError, ValueError):
                c = None
        if c is None:
            try:
                mins_f, aws_f, _ = read_log(path, rows=False)
            except Exception as exc:                     # one bad file mustn't sink the build
                print("Skipped {}: {!r}".format(os.path.basename(path), exc))
                continue
            c = {"v": CACHE_V, "sig": sig(path), "mins": mins_f, "aws": aws_f, "segs": {}}
            if cache:
                with open(cfile(path), "w") as fh:
                    json.dump(c, fh, separators=(",", ":"))
        C[path] = c
        M.update(c["mins"])
        rd = raw.setdefault(os.path.basename(path)[6:16], [0, 0])
        rd[0] += c["aws"][0]
        rd[1] += c["aws"][1]
    mins, days = classify(M, raw, exclude, cuts, keeps, args.learn_from, motor)
    if args.drive:                                       # first, so the logbook has it even if the polar can't be built
        fix = write_drive(mins, args.drive)
        print("For the logbook: {} minutes differ from the switch ({} now motoring, {} now sailing).".format(
            len(fix), sum(1 for x in fix.values() if x[0] == "m"), sum(1 for x in fix.values() if x[0] == "s")))
    if args.learn_from:
        print("Learning from {} on; earlier days are kept for their timelines only.".format(args.learn_from))
    drop = set(k for k, v in mins.items() if v["f"] in "xcymazr")
    force = set(k for k, v in mins.items() if v["f"] == "s" and v["mot"])    # marked Sailing over the switch's motoring
    print("{} minutes logged; left out: {} motoring (button or rpm), {} motoring found in the data, {} marked motoring, {} log reading zero, {} not moving, {} cut, {} on days left out; {} marked sailing.".format(
        len(mins), *[sum(1 for v in mins.values() if v["f"] == f) for f in "mayzrcx"], sum(1 for v in mins.values() if v["d"] == "k")))
    import hashlib
    segs, nrows = [], 0
    for path in paths:                                   # pass 2: steady minutes, a file at a time
        c = C.get(path)
        if c is None or (args.learn_from and os.path.basename(path)[6:16] < args.learn_from):
            continue
        mine = sorted(k for k in c["mins"] if k in drop)
        mine_f = sorted(k for k in c["mins"] if k in force)
        h = hashlib.sha1((gkey + ",".join(mine) + "+" + ",".join(mine_f)).encode()).hexdigest()[:16]
        got = c["segs"].get(h)
        if got is None:
            try:
                _, _, cols = read_log(path, drop=set(mine), force=set(mine_f))
                got = {"n": len(cols["t"]), "segs": segments(cols, args.window, gates)}
            except Exception as exc:
                print("Skipped {} (steady minutes): {!r}".format(os.path.basename(path), exc))
                continue
            c["segs"] = {h: got}                         # only the latest choice is kept
            if cache:
                with open(cfile(path), "w") as fh:
                    json.dump(c, fh, separators=(",", ":"))
        nrows += got["n"]
        segs.extend(got["segs"])
    rows = range(nrows)                                  # only the count is used below
    print("{} files, {} sailing rows ({:.1f} hours under sail), read in {:.0f} s.".format(
        len(paths), nrows, nrows / 3600.0, time.time() - t_start))
    for s_ in segs:                                      # mark the steady minutes used
        v = mins.get(minute_key(s_["t"]))
        if v and v["f"] == "s":
            v["f"] = "u"
    if args.days_dir:
        write_days(mins, days, args.days_dir)
    if nrows < args.window * 2:
        print("Too little data to analyse yet.")
        if args.json:
            write_json(args.json, {"hours": round(nrows / 3600.0, 1), "status": "Too little sailing logged yet.", "days": days, "learn_from": args.learn_from})
        return 1
    print("{} steady-state segments of {}s ({:.0f}% of logged time).".format(
        len(segs), args.window, 100.0 * len(segs) * args.window / max(len(rows), 1)))
    if not segs:
        print("Nothing steady. Loosen with --window 40, or check the data.")
        if args.json:
            write_json(args.json, {"hours": round(len(rows) / 3600.0, 1), "segments": 0,
                                   "status": "No steady sailing found yet.", "days": days, "learn_from": args.learn_from})
        return 1

    solved = tack_check(segs, args.offset_search)
    if args.apply_offset and solved:
        print("\nRebuilding with the solved offset applied.")
        for s_ in segs:
            awa = s_["awa"] - solved * s_["tack"]
            s_["twa"], s_["tws"] = true_wind(awa, s_["aws"], s_["stw"])

    cells = bin_segments(segs)
    coverage_map(cells, args.min_samples)

    table = build_table(cells, args.min_samples, args.percentile)
    measured = sum(1 for tws in TWS_BINS for twa in TWA_BINS if table[tws][twa])
    ratio = bias_vs_estimate(table)
    if ratio:
        print("\nMeasured vs estimated: ratio {:.3f} across {} cells.".format(
            ratio, measured))
        print("  The boat is {:.1f}% {} than the design estimate; unfilled cells".format(
            abs(ratio - 1) * 100, "quicker" if ratio > 1 else "slower"))
        print("  are rescaled to match.")
    table = fill_from_estimate(table, ratio)

    print_table(table)
    best_vmg(table)
    write_pol(table, args.out)
    if args.json:
        out = {"hours": round(len(rows) / 3600.0, 1), "status": "ok",
               "segments": len(segs), "measured": measured, "cells": len(TWS_BINS) * len(TWA_BINS),
               "ratio": round(ratio, 3) if ratio else None, "offset": solved, "percentile": args.percentile,
               "tws": TWS_BINS, "twa": TWA_BINS,
               # rows by TWS, columns by TWA - as the app's PX_POLAR
               "v": [[round(table[w][a][0], 2) for a in TWA_BINS] for w in TWS_BINS],
               "src": [[table[w][a][1] for a in TWA_BINS] for w in TWS_BINS],
               "n": [[len(cells.get((w, a), [])) for a in TWA_BINS] for w in TWS_BINS],
               "first": os.path.basename(paths[0])[6:16], "last": os.path.basename(paths[-1])[6:16],
               "days": days, "excluded": sorted(exclude), "steady": args.steady, "learn_from": args.learn_from,
               "until": args.until,
               "cuts": len(cuts), "keeps": len(keeps), "motor": len(motor),
               # steady minutes on each tack (twa >= 0 is one, < 0 the other): the
               # port/starboard check means little when one tack has most of them
               "tacks": [sum(1 for s_ in segs if s_["tack"] > 0), sum(1 for s_ in segs if s_["tack"] < 0)]}
        # every steady minute, for the scatter: [tws, twa, stw, day index, tack,
        # minute of the day (UTC, as the day itself)], so the app can say when a dot was
        di = {d["day"]: i for i, d in enumerate(days)}
        for d in days:
            d["segs"] = 0
        for s_ in segs:
            dk = minute_key(s_["t"])[:10]
            if dk in di:
                days[di[dk]]["segs"] += 1
        pts = segs if len(segs) <= 5000 else [segs[int(i * len(segs) / 5000.0)] for i in range(5000)]
        out["pts"] = [[round(s_["tws"], 1), round(s_["twa"]), round(s_["stw"], 2), di.get(minute_key(s_["t"])[:10], -1), s_["tack"],
                       int(s_["t"] // 60) % 1440] for s_ in pts]
        write_json(args.json, out)
    print("\nWrote {} ({}/{} cells measured, {:.0f}th percentile).".format(
        args.out, measured, len(TWS_BINS) * len(TWA_BINS),
        args.percentile))
    return 0


if __name__ == "__main__":
    sys.exit(main())
