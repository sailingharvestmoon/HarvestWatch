#!/usr/bin/env python3
"""
Harvest Watch - detailed coastlines for the weather maps (netlify/coast/)
=========================================================================
land.png (Natural Earth, 1-minute cells) is right zoomed out, but a mile or
more off close in: around Eleuthera its coastline missed the chart's by up
to 3 nm. This makes 1-degree tiles of OpenStreetMap's land polygons at
4 arc-seconds (900 cells a degree, about 120 m), which the Maps view draws
its coastlines from at zoom 8 and closer (wmCoast in index.html).

  curl -O https://osmdata.openstreetmap.de/download/land-polygons-split-4326.zip
  python3 tools/wxmaps/make_coast.py land-polygons-split-4326.zip netlify/coast

(The shapefile is read straight out of the zip by the few lines below; only
Pillow is needed.)

Each tile <south>_<west>.png (e.g. 25_-77.png covers 25-26 N, 77-76 W) is a
1-bit image, row 0 at the NORTH edge, white = land. Tiles that are all sea
are left out; tiles that are all land are listed in index.json instead.
Run it again only to pick up coastline changes in OpenStreetMap.
Data (c) OpenStreetMap contributors, ODbL 1.0.
"""
import json
import math
import os
import struct
import sys
import time
import zipfile

from PIL import Image, ImageDraw

BOX = (15, -82, 46, -60)              # south, west, north, east: Maine to the Bahamas (as the depth map)
RES = 900                             # cells per degree


def ring_area(ring):
    a = 0.0
    for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
        a += x1 * y2 - x2 * y1
    return a / 2.0


def polygons(src, box):
    """(bbox, rings) of each polygon in a .shp (or the .shp inside a .zip)
    whose bounding box meets box = (west, south, east, north). The format:
    a 100-byte header, then records of [number, length] (big-endian) and a
    little-endian body: type 5, bbox, part count, point count, part starts,
    points."""
    if src.endswith(".zip"):
        z = zipfile.ZipFile(src)
        name = next(n_ for n_ in z.namelist() if n_.endswith(".shp"))
        fh = z.open(name)
    else:
        fh = open(src, "rb")
    w, s, e, n = box
    fh.read(100)
    while True:
        head = fh.read(8)
        if len(head) < 8:
            break
        _, words = struct.unpack(">ii", head)
        body = fh.read(words * 2)
        if struct.unpack("<i", body[:4])[0] != 5:
            continue
        x0, y0, x1, y1 = struct.unpack("<4d", body[4:36])
        if x1 < w or x0 > e or y1 < s or y0 > n:
            continue
        nparts, npts = struct.unpack("<2i", body[36:44])
        parts = list(struct.unpack("<%di" % nparts, body[44:44 + 4 * nparts])) + [npts]
        flat = struct.unpack("<%dd" % (2 * npts), body[44 + 4 * nparts:44 + 4 * nparts + 16 * npts])
        pts = list(zip(flat[0::2], flat[1::2]))
        yield (x0, y0, x1, y1), [pts[parts[k]:parts[k + 1]] for k in range(nparts)]


def main():
    shp, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    s, w, n, e = BOX
    tiles, shapes = {}, 0
    for bbox, rings in polygons(shp, (w, s, e, n)):
        shapes += 1
        # shapefile rings: outer ones clockwise (negative area with y up), holes anticlockwise
        kinds = [ring_area(r) < 0 for r in rings]
        x0, y0, x1, y1 = bbox
        for la in range(max(s, math.floor(y0)), min(n - 1, math.floor(y1)) + 1):
            for lo in range(max(w, math.floor(x0)), min(e - 1, math.floor(x1)) + 1):
                im = tiles.get((la, lo))
                if im is None:
                    im = tiles[(la, lo)] = Image.new("L", (RES, RES), 0)
                d = ImageDraw.Draw(im)
                for ring, outer in zip(rings, kinds):
                    if len(ring) < 3:
                        continue
                    d.polygon([((x - lo) * RES, (la + 1 - y) * RES) for x, y in ring], fill=255 if outer else 0)
    land, coast, size = [], [], 0
    for (la, lo), im in sorted(tiles.items()):
        lo_, hi_ = im.getextrema()
        key = "{}_{}".format(la, lo)
        if lo_ == 255:
            land.append(key)
        elif hi_ == 255:
            path = os.path.join(out, key + ".png")
            im.point(lambda v: 255 if v >= 128 else 0).convert("1").save(path, optimize=True)
            size += os.path.getsize(path)
            coast.append(key)
    meta = {"version": 1, "box": [s, w, n, e], "res": RES, "built": int(time.time()),
            "land": land, "coast": coast,
            "source": "OpenStreetMap land polygons (osmdata.openstreetmap.de, split, WGS84), (c) OpenStreetMap contributors, ODbL"}
    with open(os.path.join(out, "index.json"), "w") as fh:
        json.dump(meta, fh, separators=(",", ":"))
    print("{} shapes; {} coastal tiles ({:.1f} MB), {} all-land".format(shapes, len(coast), size / 1e6, len(land)))


if __name__ == "__main__":
    main()
