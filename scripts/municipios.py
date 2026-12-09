"""Rehace config/municipios.csv (id,mun) con el municipio de OSM de cada estación de out/now.json
(o de la rama data). Conserva los que ya estaban; solo pregunta los que faltan.
Uso: python3 scripts/municipios.py [now.json]"""

import csv
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scraper"))
from aragonwx import mun  # noqa: E402

src = Path(sys.argv[1] if len(sys.argv) > 1 else "out/now.json")
doc = json.loads(src.read_text())
I = {c: i for i, c in enumerate(doc["cols"])}
known = mun.load()
pts = [(r[I["id"]], r[I["lat"]], r[I["lon"]]) for r in doc["rows"]
       if r[I["id"]] not in known and r[I["lat"]] is not None]
print(f"{len(known)} conocidas, {len(pts)} por preguntar")
got = mun.lookup(pts)
known.update(got)
with open(mun.CSV, "w", newline="", encoding="utf-8") as f:
    w = csv.writer(f)
    w.writerow(["id", "mun"])
    for k in sorted(known):
        w.writerow([k, known[k]])
print(f"{len(got)} nuevas; {sum(v != '-' for v in known.values())} con municipio de {len(known)}")
