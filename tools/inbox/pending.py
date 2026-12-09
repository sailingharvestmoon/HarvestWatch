#!/usr/bin/env python3
"""
Harvest Watch - what the widget sent since the last filing, ready for the tracker
================================================================================
The iPhone widget's "Hours & notes" put one document per entry in the cloud database
(Firestore inbox/, public to read). Each morning a scheduled Claude session files them
into the maintenance tracker (a claude.ai page with its own database); see FILING.md.

This does the mechanical half: it reads inbox/, leaves out what the tracker's ledger
(meta/widgetInbox, field done) has already filed, and works out the new Generator and
Outboard meter documents with the hours added - exactly as the tracker's own quick-add
buttons record them (one history line per day, marked quick, with "added").

  python3 pending.py --dir DIR --versions generator=N,outboard=N [--today YYYY-MM-DD]

DIR holds the tracker documents as ArtifactData's out_dir saves them:
  DIR/meters/generator.json, DIR/meters/outboard.json, and DIR/meta/widgetInbox.json if it exists.
--versions gives the meter documents' versions as that read printed them (the files don't hold them).
Prints one JSON object:
  notes    the notes to file, oldest first: {id, text, at (ms), day, when (local time)}
  hours    the hours entries being added
  meters   {engine: {version, data}} - the whole new meter document to write, pinned to version
  history  entries for the tracker's History tab (history/<today>_claude), one per meter changed
  ledger   the new meta/widgetInbox document: done[] already has the hours; add each note's id
           (with where it went) before writing it
Nothing is written anywhere by this script.
"""
import argparse
import datetime
import json
import os
import sys
import urllib.request

VESSEL = "harvest-moon"
LIST = ("https://firestore.googleapis.com/v1/projects/harvest-moon-watch/databases/(default)/documents/inbox"
        "?pageSize=300")
TZ_NAME = "America/Nassau"


def val(f):
    for k in ("stringValue", "integerValue", "doubleValue", "booleanValue"):
        if k in f:
            v = f[k]
            return int(v) if k == "integerValue" else v
    return None


def fetch_inbox():
    out, token = [], None
    while True:
        url = LIST + ("&pageToken=" + token if token else "")
        with urllib.request.urlopen(url, timeout=30) as r:
            j = json.load(r)
        for d in j.get("documents", []):
            e = {k: val(v) for k, v in d.get("fields", {}).items()}
            e["id"] = d["name"].rsplit("/", 1)[1]
            if e.get("vessel") == VESSEL:
                out.append(e)
        token = j.get("nextPageToken")
        if not token:
            return out


def load_doc(path):
    """(data, version) from an out_dir file, or (None, None)."""
    if not os.path.exists(path):
        return None, None
    with open(path) as fh:
        j = json.load(fh)
    if isinstance(j, dict) and isinstance(j.get("data"), dict):
        return j["data"], j.get("version")
    return j, None


def r2(x):
    return round(x + 1e-9, 2)


def num(x):
    return ("%.2f" % x).rstrip("0").rstrip(".")


def amount(engine, minutes):
    return "%d min" % minutes if engine == "outboard" else "%s h" % num(minutes / 60)


def part(e):
    m = int(round(e.get("minutes") or (e.get("hours") or 0) * 60))
    how = e.get("how")
    if how == "timer":
        return "timer %s" % amount(e["engine"], m)
    return "+%s%s" % (amount(e["engine"], m), " typed" if how == "typed" else "")


def add_hours(meter, entries, now_iso):
    """meter (the document's data) with the entries' minutes added, day by day. Returns (new, old value)."""
    m = json.loads(json.dumps(meter))
    hist = m.get("history") or []
    old = m.get("value") or 0
    by_day = {}
    for e in entries:
        by_day.setdefault(e["day"], []).append(e)
    for day in sorted(by_day):
        es = sorted(by_day[day], key=lambda e: e.get("at") or 0)
        mins = sum(int(round(e.get("minutes") or (e.get("hours") or 0) * 60)) for e in es)
        add = r2(mins / 60.0)
        if add <= 0:
            continue
        words = ", ".join(part(e) for e in es)
        # the last line on or before this day (history is kept in date order)
        k = len(hist) - 1
        while k >= 0 and str(hist[k].get("date", "")) > day:
            k -= 1
        if k >= 0 and hist[k].get("date") == day and hist[k].get("quick"):
            h = hist[k]
            h["added"] = r2((h.get("added") or 0) + add)
            h["value"] = r2((h.get("value") or 0) + add)
            h["note"] = ((h.get("note") or "").rstrip() + "; widget " + words).lstrip("; ")
            later = k + 1
        else:
            prev = hist[k]["value"] if k >= 0 else 0
            hist.insert(k + 1, {"date": day, "value": r2(prev + add), "quick": True, "added": add,
                                "note": "Widget: " + words})
            later = k + 2
        for h in hist[later:]:                     # readings after this day all move up by the same
            if isinstance(h.get("value"), (int, float)):
                h["value"] = r2(h["value"] + add)
        m["value"] = r2((m.get("value") or 0) + add)
        if not m.get("date") or day > m["date"]:
            m["date"] = day
    m["history"] = hist
    m["updatedAt"] = now_iso
    m["updatedBy"] = None
    m["updatedByName"] = "Claude (widget)"
    return m, old


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True)
    ap.add_argument("--versions", default="", help="generator=48,outboard=38")
    ap.add_argument("--today")
    a = ap.parse_args()
    versions = {}
    for kv in filter(None, a.versions.split(",")):
        k, _, v = kv.partition("=")
        versions[k.strip()] = int(v)
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo(TZ_NAME)
    except Exception:
        tz = datetime.timezone(datetime.timedelta(hours=-5))
    now = datetime.datetime.now(tz)
    today = a.today or now.date().isoformat()
    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")

    ledger, _ = load_doc(os.path.join(a.dir, "meta", "widgetInbox.json"))
    ledger = ledger or {}
    done = dict(ledger.get("done") or {})
    entries = [e for e in fetch_inbox() if e["id"] not in done]
    entries.sort(key=lambda e: e.get("at") or 0)

    def when(ms):
        return datetime.datetime.fromtimestamp(ms / 1000, tz).strftime("%a %b %-d, %-I:%M %p")

    notes = [{"id": e["id"], "text": e.get("text") or "", "at": e.get("at"), "day": e.get("day"),
              "when": when(e.get("at") or 0)} for e in entries if e.get("kind") == "note" and (e.get("text") or "").strip()]
    hours = [e for e in entries if e.get("kind") == "hours" and e.get("engine") in ("generator", "outboard")]

    meters, history = {}, []
    for eng in ("generator", "outboard"):
        es = [e for e in hours if e["engine"] == eng]
        if not es:
            continue
        doc, version = load_doc(os.path.join(a.dir, "meters", eng + ".json"))
        if doc is None:
            sys.exit("meters/%s.json is missing from %s: read the meters collection with out_dir first" % (eng, a.dir))
        new, old = add_hours(doc, es, now_iso)
        meters[eng] = {"version": versions.get(eng, version), "data": new}
        mins = sum(int(round(e.get("minutes") or (e.get("hours") or 0) * 60)) for e in es)
        history.append({"t": now_iso, "col": "meters", "id": eng, "op": "edit", "title": doc.get("label") or eng.title(),
                        "ch": [["value", num(old), num(new["value"])]], "name": "Claude (widget)"})
        for e in es:
            done[e["id"]] = "meters/" + eng
    # entries the widget doesn't know how to file (an unknown kind) are recorded as skipped
    for e in entries:
        if e.get("kind") not in ("note", "hours") or (e.get("kind") == "hours" and e.get("engine") not in ("generator", "outboard")):
            done[e["id"]] = "skipped"
        elif e.get("kind") == "note" and not (e.get("text") or "").strip():
            done[e["id"]] = "skipped (empty)"
    # forget ledger lines older than 30 days (the widget clears inbox/ after 14)
    cutoff = (now.timestamp() - 30 * 86400) * 1000
    def at_of(i):
        try:
            return int(i.split("-")[-2])
        except (ValueError, IndexError):
            return 0
    done = {k: v for k, v in done.items() if at_of(k) >= cutoff}
    print(json.dumps({"today": today, "notes": notes, "hours": hours, "meters": meters, "history": history,
                      "ledger": {"done": done, "lastRun": now_iso}}, indent=1))


if __name__ == "__main__":
    main()
