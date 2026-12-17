#!/usr/bin/env python3
"""
HARMONIE-AROME de AEMET (0,025° ≈ 2,5 km, dominio Península y Baleares) para la capa
de modelos del mapa, junto a AROME de Météo-France (arome.py) y con su mismo formato.

Fuente: AEMET OpenData (requiere AEMET_API_KEY):
  /api/modelos/numericos/harmonie/pb/pasada/{00|06|12|18}/alcance/{0..72}/parametro/{p}/formato/grib
Cada petición da un JSON con un enlace firmado («datos») a un .tar.gz con un GRIB1 (centro
lemm, tabla local 253) de una pasada, un alcance y un parámetro. No se puede pedir una
fecha: cada pasada (00, 06, 12, 18) es siempre la última que hay de esa hora; la fecha
real va en el nombre del fichero (fc2026121712+012h00m_11.grb). Rejilla lat/lon regular
de 0,025°, 1171×701 puntos, de 30,5 a 48°N y de 19,5°W a 9,75°E, con las filas de sur a
norte. Pasadas cada 6 h, de H+00 a H+72, completas ~3–4 h después.

Parámetros que se usan (indicatorOfParameter; el 71 y la T a 850 hPa, solo para el archivo de harmonie_arch.py):
  11     temperatura (K): el mensaje a 2 m (también trae 850, 500 y 300 hPa)
  61     precipitación total acumulada desde H+00 (kg/m²)
  33-34  viento u/v (m/s) a 10, 80 y 100 m: se usa 10 m (hay que pedirlos juntos: «33-34»)
  228    racha máxima a 10 m en la última hora (m/s)
  71     nubosidad total (0-1)

Campos que se publican (mismos PNG y códigos que AROME, ver arome.py):
  t2m, pr1, pacc, wind (viento medio a 10 m, km/h, código = km/h), gust, y por día tx, tn, gx.

Una pasada se da por completa cuando su H+72 ya está en OpenData. Se procesa por partes
(límite de tiempo por vuelta) en --stage; con las 73 horas se escribe en --publish con
manifest.json y el workflow (harmonie.yml) lo sube a la rama «harmonie».

    python -m aragonwx.harmonie --stage ../out/harmonie_stage --publish ../out/harmonie_pub --published-run <id>
"""

import argparse
from datetime import datetime, timedelta, timezone
import io
import json
import os
import re
import shutil
import tarfile
import time
from pathlib import Path

import numpy as np
import requests

from . import harmonie_arch as HA
from .arome import carry_history, daily_extremes, to_png
from .common import dump_json, log

API = "https://opendata.aemet.es/opendata/api/modelos/numericos/harmonie/pb"
RUNS = ("00", "06", "12", "18")
NHOURS = 73        # H+00 a H+72
BRANCH = "harmonie"
# rejilla de OpenData (centros de celda); filas de sur a norte en el GRIB
LAT_S, LON_W, STEP, NI, NJ = 30.5, -19.5, 0.025, 1171, 701
# recorte: Península y Baleares con algo de margen (en la vista «Aragón» la web lo recorta a Aragón)
S, N, W, E = 35.0, 44.5, -10.5, 5.0
PARAMS = ("11", "61", "33-34", "228", "71")   # 71 (nubosidad total): solo para el archivo de HARMONIE-AROME-Aragón
PACE = 1.2         # segundos mínimos entre peticiones a la API (cupo de la clave)

http = requests.Session()
http.headers["User-Agent"] = "AragonWX (+https://github.com/ccalvosa/AragonWX)"
_last_call = [0.0]


def crop_index():
    """Filas (de norte a sur, tras dar la vuelta) y columnas del recorte en la rejilla nativa."""
    j0, j1 = round((S - LAT_S) / STEP), round((N - LAT_S) / STEP)   # índices desde el sur
    i0, i1 = round((W - LON_W) / STEP), round((E - LON_W) / STEP)
    return (j0, j1), slice(i0, i1 + 1)


(J_S, J_N), IS = crop_index()
AR = HA.ar_index(N, W, STEP)   # recuadro de Aragón dentro del recorte


def ident(run):
    return f"{run}@harmonie-pb@{S},{W},{N},{E}"


# ------------------------------------------------------------------ OpenData
def fetch_tar(key, pasada, hour, param, tries=5):
    """(nombre del GRIB, bytes) del alcance pedido; None si OpenData dice que no existe."""
    url = f"{API}/pasada/{pasada}/alcance/{hour}/parametro/{param}/formato/grib"
    for k in range(tries):
        try:
            wait = PACE - (time.time() - _last_call[0])
            if wait > 0:
                time.sleep(wait)
            _last_call[0] = time.time()
            r = http.get(url, headers={"api_key": key}, timeout=60)
            if r.status_code == 429:
                raise RuntimeError("límite de peticiones")
            j = r.json()
            if j.get("estado") == 404:
                return None
            if j.get("estado") != 200 or not j.get("datos"):
                raise RuntimeError(f"{j.get('estado')} {j.get('descripcion')}")
            rd = http.get(j["datos"], timeout=300)
            rd.raise_for_status()
            with tarfile.open(fileobj=io.BytesIO(rd.content), mode="r:gz") as tf:
                for m in tf.getmembers():
                    if m.isfile() and m.name.endswith(".grb"):
                        return Path(m.name).name, tf.extractfile(m).read()
            raise RuntimeError("el tar no trae ningún GRIB")
        except Exception as e:   # noqa: BLE001
            log(f"  HARMONIE {pasada}/{hour}/{param} intento {k + 1}: {type(e).__name__}: {e}")
            time.sleep(min(10 * 2 ** k, 120))
    raise RuntimeError(f"HARMONIE: no se pudo bajar {pasada}/{hour}/{param}")


def run_of(name):
    """fc2026121712+012h00m_11.grb -> ('2026-12-17T12:00:00Z', 12)"""
    m = re.match(r"fc(\d{8})(\d{2})\+(\d{3})h", name)
    if not m:
        raise ValueError(f"nombre inesperado: {name}")
    return f"{m.group(1)[:4]}-{m.group(1)[4:6]}-{m.group(1)[6:]}T{m.group(2)}:00:00Z", int(m.group(3))


def newest_complete(key, published):
    """La pasada más reciente con H+72 en OpenData. Solo se miran las pasadas que pueden ser más nuevas
    que la publicada (por orden, de la más probable a la más vieja)."""
    now = datetime.now(timezone.utc)
    pub = published.split("@")[0] if published else ""
    best = None
    for back in range(3, 30, 6):   # pasadas de hace ~3 h, ~9 h, ~15 h… (la última completa suele ser de hace 4–9 h)
        t = (now - timedelta(hours=back)).replace(minute=0, second=0, microsecond=0)
        t -= timedelta(hours=t.hour % 6)
        cand = t.strftime("%Y-%m-%dT%H:00:00Z")
        if pub and cand <= pub:
            break
        got = fetch_tar(key, t.strftime("%H"), 72, "207")   # el más ligero (~10 KB)
        if got is None:
            continue
        run, _ = run_of(got[0])
        if run == cand:
            best = run
            break
    return best


# ------------------------------------------------------------------ GRIB
def decode(buf):
    """{(indicatorOfParameter, tipo de nivel, nivel): campo del recorte, filas de norte a sur}."""
    import tempfile
    import pygrib
    out = {}
    with tempfile.NamedTemporaryFile(suffix=".grb") as tmp:
        tmp.write(buf)
        tmp.flush()
        with pygrib.open(tmp.name) as grbs:
            for g in grbs:
                if (g.Ni, g.Nj) != (NI, NJ) or abs(g.latitudeOfFirstGridPointInDegrees - LAT_S) > 1e-3 \
                        or abs(g.longitudeOfFirstGridPointInDegrees - LON_W) > 1e-3 or g.jScansPositively != 1:
                    raise ValueError("rejilla inesperada")
                v = np.ma.filled(np.ma.asarray(g.values, dtype=np.float32), np.nan)
                out[(g.indicatorOfParameter, str(g.indicatorOfTypeOfLevel), g.level)] = v[J_S:J_N + 1][::-1, IS]
    return out


def fetch_hour(key, run, hour):
    pasada = run[11:13]
    f = {}
    for p in PARAMS:
        got = fetch_tar(key, pasada, hour, p)
        if got is None:
            raise RuntimeError(f"H+{hour} parámetro {p}: no está en OpenData")
        r, h = run_of(got[0])
        if (r, h) != (run, hour):
            raise RuntimeError(f"H+{hour} parámetro {p}: OpenData ya da otra pasada ({got[0]})")
        f.update(decode(got[1]))
    return f


# ------------------------------------------------------------------ proceso
def process(stage, publish, published_run, budget):
    key = os.environ.get("AEMET_API_KEY")
    if not key:
        log("  HARMONIE: AEMET_API_KEY no definida")
        return False
    t_start = time.time()
    run = newest_complete(key, published_run)
    if not run:
        log("  HARMONIE: ninguna pasada nueva completa")
        return False
    if ident(run) == published_run:
        log(f"  HARMONIE: la pasada {run} ya está publicada")
        return False
    sdir = stage / ident(run).replace(":", "").replace("@", "_").replace(",", "_")
    if stage.exists():
        for d in stage.iterdir():
            if d != sdir:
                shutil.rmtree(d, ignore_errors=True)
    sdir.mkdir(parents=True, exist_ok=True)
    done = {int(p.stem[1:]) for p in sdir.glob("h*.done")}
    for hour in range(NHOURS):
        if hour in done:
            continue
        if time.time() - t_start > budget:
            log(f"  HARMONIE {run}: {len(done)}/{NHOURS} horas; se sigue en la próxima vuelta")
            return False
        f = fetch_hour(key, run, hour)
        t2 = f.get((11, "sfc", 2))   # pygrib: «sfc» = superficie o altura sobre el suelo, «pl» = presión
        acc = f.get((61, "sfc", 0))
        u, v = f.get((33, "sfc", 10)), f.get((34, "sfc", 10))
        g = f.get((228, "sfc", 10))
        if t2 is None or acc is None or u is None or v is None or g is None:
            raise RuntimeError(f"H+{hour}: faltan campos ({sorted(f)})")
        to_png(sdir / f"t2m_{hour:02d}.png", t2 - 273.15, "t2m")
        np.save(sdir / f"acc{hour:02d}.npy", acc)
        to_png(sdir / f"pacc_{hour:02d}.png", acc, "pacc")
        if hour > 0:
            prev = sdir / f"acc{hour - 1:02d}.npy"
            to_png(sdir / f"pr1_{hour:02d}.png", np.clip(acc - np.load(prev), 0, None), "pr1")
        to_png(sdir / f"wind_{hour:02d}.png", np.hypot(u, v) * 3.6, "gust")
        # archivo de HARMONIE-AROME-Aragón: recorte de Aragón de esta hora (harmonie_arch.py)
        if int(run[11:13]) in HA.ARCH_RUNS:
            nan = np.full(t2.shape, np.nan, np.float32)
            HA.save_hour(sdir, hour, {k: a[AR] for k, a in (
                ("t2m", t2 - 273.15), ("u10", u), ("v10", v), ("tcc", f.get((71, "sfc", 0), nan)),
                ("t850", f.get((11, "pl", 850), nan + 273.15) - 273.15), ("acc", acc))})
        if hour > 0:   # en H+00 la racha de «la última hora» no tiene sentido
            to_png(sdir / f"gust_{hour:02d}.png", g * 3.6, "gust")
        (sdir / f"h{hour:02d}.done").touch()
        done.add(hour)
    # pasada completa: extremos de cada día (con las horas de hoy de la pasada anterior) y se publica
    for p in list(sdir.glob("tx_*.png")) + list(sdir.glob("tn_*.png")) + list(sdir.glob("gx_*.png")):
        p.unlink()
    nprev = carry_history(sdir, publish, run, branch=BRANCH)
    cover = daily_extremes(sdir, run)
    if nprev:
        log(f"  HARMONIE: {nprev} horas de hoy de pasadas anteriores para los extremos del día")
    try:
        a = HA.build(sdir, run, publish.parent / "hmos_pending")
        if a:
            log(f"  HARMONIE: archivo de la noche {a.name} ({a.stat().st_size / 1e3:.0f} kB)")
    except Exception as e:   # noqa: BLE001  (el archivo no debe impedir publicar el mapa)
        log(f"  HARMONIE: no se pudo archivar ({type(e).__name__}: {e})")
    if publish.exists():
        shutil.rmtree(publish)
    publish.mkdir(parents=True)
    names = ("t2m", "pr1", "pacc", "wind", "gust", "tx", "tn", "gx")
    hours = {v: sorted(int(p.stem.split("_")[1]) for p in sdir.glob(f"{v}_*.png")) for v in names}
    for p in sdir.glob("*.png"):
        shutil.copy(p, publish / p.name)
    dump_json(publish / "manifest.json", {
        "model": "HARMONIE-AROME 0,025° (AEMET)", "run": run, "id": ident(run), "generated": int(time.time()),
        "bbox": [S, W, N, E], "w": IS.stop - IS.start, "h": J_N - J_S + 1, "hours": hours,
        "grid": "latlon", "step": STEP,
        "enc": {"pr1": "sqrt25", "pacc": "sqrt16", "wind": "linear1", "gust": "linear1", "t2m": "t40x2.5",
                "tx": "t40x2.5", "tn": "t40x2.5", "gx": "linear1"},
        "daycover": {str(k): v for k, v in cover.items()},
    })
    log(f"  HARMONIE: pasada {run} lista para publicar ({sum(len(v) for v in hours.values())} imágenes, "
        f"{sum(p.stat().st_size for p in publish.glob('*.png')) / 1e6:.1f} MB)")
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--stage", type=Path, required=True)
    ap.add_argument("--publish", type=Path, required=True)
    ap.add_argument("--published-run", default="")
    ap.add_argument("--budget", type=float, default=480, help="segundos máximos por vuelta")
    a = ap.parse_args()
    try:
        ready = process(a.stage, a.publish, a.published_run.strip(), a.budget)
    except Exception as e:   # noqa: BLE001
        log(f"  HARMONIE: ERROR {type(e).__name__}: {e}")
        ready = False
    (a.publish.parent / "harmonie_ready").unlink(missing_ok=True)
    if ready:
        (a.publish.parent / "harmonie_ready").write_text("1")


if __name__ == "__main__":
    main()
