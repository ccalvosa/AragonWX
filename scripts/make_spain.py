"""Límites de España desde es-atlas (IGN, CC BY 4.0): assets/provincias_es.geojson (límites
provinciales, cada arco una vez) y assets/espana.geojson (contorno, sin Ceuta, Melilla ni Gibraltar).

    curl -o provinces.json https://cdn.jsdelivr.net/npm/es-atlas@0.6.0/es/provinces.json
    python scripts/make_spain.py provinces.json assets
"""
import json
import sys

src, out = sys.argv[1], sys.argv[2]
t = json.load(open(src))
(sx, sy), (tx, ty) = t["transform"]["scale"], t["transform"]["translate"]

arcs = []
for a in t["arcs"]:
    x = y = 0
    pts = []
    for dx, dy in a:
        x += dx; y += dy
        pts.append([round(x * sx + tx, 4), round(y * sy + ty, 4)])
    arcs.append(pts)


def arc(i):
    return arcs[i] if i >= 0 else arcs[~i][::-1]


def ring(idx):
    pts = []
    for i in idx:
        a = arc(i)
        pts.extend(a if not pts else a[1:])
    return pts


def polys(g):
    if g["type"] == "Polygon":
        return [p for p in [[ring(r) for r in g["arcs"] if len(ring(r)) >= 4]] if p]
    if g["type"] == "MultiPolygon":
        return [q for q in ([ring(r) for r in p if len(ring(r)) >= 4] for p in g["arcs"]) if q]
    return []


def arc_ids(g):
    rs = [g["arcs"]] if g["type"] == "Polygon" else g["arcs"]
    for p in rs:
        for r in p:
            for i in r:
                yield i if i >= 0 else ~i


# fuera Ceuta (51), Melilla (52) y Gibraltar (54)
geoms = [g for g in t["objects"]["provinces"]["geometries"] if str(g.get("id")) not in ("51", "52", "54")]
used = sorted({i for g in geoms for i in arc_ids(g)})
lines = [arcs[i] for i in used]
json.dump({"type": "FeatureCollection", "features": [{"type": "Feature",
           "properties": {"name": "Límites provinciales de España", "source": "es-atlas 0.6.0 (IGN, CC BY 4.0)"},
           "geometry": {"type": "MultiLineString", "coordinates": lines}}]},
          open(f"{out}/provincias_es.geojson", "w"), separators=(",", ":"))

from shapely.geometry import shape, mapping  # noqa: E402
from shapely.ops import unary_union  # noqa: E402

shp = [shape({"type": "MultiPolygon", "coordinates": polys(g)}).buffer(0) for g in geoms]
nat = unary_union(shp)
parts = list(nat.geoms) if nat.geom_type == "MultiPolygon" else [nat]
parts = [p for p in parts if p.area > 1e-4]   # fuera islotes diminutos
coords = [[[[round(x, 4), round(y, 4)] for x, y in p.exterior.coords]] for p in parts]
json.dump({"type": "FeatureCollection", "features": [{"type": "Feature",
           "properties": {"name": "España (sin Ceuta ni Melilla)", "source": "es-atlas 0.6.0 (IGN, CC BY 4.0)"},
           "geometry": {"type": "MultiPolygon", "coordinates": coords}}]},
          open(f"{out}/espana.geojson", "w"), separators=(",", ":"))
print(len(geoms), "provincias,", len(lines), "arcos,", len(coords), "polígonos,",
      sum(1 for c in coords if c[0][0][1] < 30), "en Canarias")
