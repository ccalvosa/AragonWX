"""
Weather Underground del resto de España («WUES»). No se descarga aquí: lo hace wu-es.yml
(aragonwx/wu_es.py) y lo publica en la rama «wu-es»; esto solo lee ese JSON.
Las estaciones salen de config/espana/wunderground.csv y solo se ven en «España».
"""

import os
import time

from ..common import ROOT, log, read_csv, session

URL = "https://raw.githubusercontent.com/{repo}/wu-es/wu_es.json"
CSV = ROOT / "config" / "espana" / "wunderground.csv"
LINK = "https://www.wunderground.com/dashboard/pws/{}"
MAX_AGE = 45 * 60


def fetch(stations, ctx):
    meta = {r["id"]: r for r in read_csv(CSV)}
    ctx["wu_es_extra"] = {i: [r["name"], float(r["lat"]), float(r["lon"]), int(r["alt"]) if r["alt"] else None, LINK.format(i)]
                          for i, r in meta.items()}
    repo = os.environ.get("GITHUB_REPOSITORY", "ccalvosa/AragonWX")
    r = session().get(URL.format(repo=repo), params={"t": int(time.time() // 60)}, timeout=(6, 30))
    r.raise_for_status()
    doc = r.json()
    age = time.time() - doc.get("ts", 0)
    if age > MAX_AGE:
        log(f"  WU España: el JSON tiene {age / 60:.0f} min; ¿está parado wu-es.yml?")
        return {}
    out = {k: o for k, o in doc.get("obs", {}).items() if k in meta}
    log(f"  WU España: {len(out)}/{len(meta)} estaciones (JSON de hace {age / 60:.0f} min)")
    return out
