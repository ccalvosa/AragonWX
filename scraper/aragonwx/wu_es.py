#!/usr/bin/env python3
"""
Weather Underground del resto de España (red «WUES»), aparte de la de Aragón (WU).

Estaciones: config/espana/wunderground.csv (las de Aragón están en config/stations.csv).
Va en su propio workflow (wu-es.yml): si Weather Underground limita a esa máquina, las de Aragón
siguen por update-data. Publica en la rama «wu-es»:

  wu_es.json        {"ts", "n", "obs": {id: {t, ta, tx, tn, hr, ws, wg, wd, gust, pr, pres}}}
  wu_es_state.json  resumen diario y clave (entre pasadas)

que lee sources/wu_es.py en cada pasada de update-data. Una petición por estación y pasada, y el
resumen diario (máxima, mínima y racha) cada hora.

    python -m aragonwx.wu_es --out ../out/wu_es.json --state ../out/wu_es_state.json
"""

import argparse
import time
from datetime import datetime
from pathlib import Path

from .common import ROOT, TZ, dump_json, load_json, log, read_csv
from .sources import wu

CSV = ROOT / "config" / "espana" / "wunderground.csv"
DAILY_EVERY = 3600
WORKERS = 6


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--state", type=Path, required=True)
    a = ap.parse_args()
    now = int(time.time())
    state = load_json(a.state, {}) or {}
    stations = read_csv(CSV)
    got = wu.fetch(stations, {"now": now, "state": state, "wu_daily_every": DAILY_EVERY, "wu_workers": WORKERS})
    obs = {k: {x: v for x, v in o.items() if v is not None} for k, o in got.items() if o.get("t")}
    # el resumen diario es de hace hasta una hora: se pone al día con el dato actual
    midnight = datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    for o in obs.values():
        if o["t"] >= midnight:
            for k, cur, f in (("tx", "ta", max), ("tn", "ta", min), ("gust", "wg", max)):
                if k in o and cur in o:
                    o[k] = f(o[k], o[cur])
    if not obs:
        raise SystemExit("Weather Underground no responde: no se publica nada")
    dump_json(a.state, state)
    dump_json(a.out, {"ts": now, "n": len(stations), "obs": obs})
    log(f"WU España: {len(obs)}/{len(stations)} estaciones con datos en {time.time() - now:.0f} s")


if __name__ == "__main__":
    main()
