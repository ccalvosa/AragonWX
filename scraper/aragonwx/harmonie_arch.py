"""
Archivo de HARMONIE-AROME (AEMET) sobre Aragón para el proyecto «HARMONIE-AROME-Aragón» (MOS de mínimas, como
AROME-Aragón). AEMET OpenData solo da la última pasada de cada hora, así que lo que no se guarda se pierde.

Lo llama harmonie.py: mientras baja una pasada, guarda cada hora el recorte de Aragón en su rejilla nativa (0,025°,
mismo recuadro que el MDT, assets/dem.json) en el directorio de trabajo (ar_HH.npz); con la pasada completa, si es
de las 12Z o las 18Z, escribe el archivo de la noche siguiente:

  runs/<D>_<HH>z.npz   D = día (hora peninsular) cuya mínima se prevé; HH = hora UTC de la pasada (del día D-1)
    hours   horas locales respecto a las 0 h del día D: -6, -3, 0, 3, 6, 9 (18, 21, 00, 03, 06, 09 h)
    t2m, u10, v10, tcc, t850   [6, filas, columnas] a esas horas (filas de norte a sur)
    tn, tx  mínima y máxima del día D (0-24 h local, de la temperatura de cada hora)
    tnn     mínima de la noche (18 h de D-1 a 9 h de D)
    prn, prd   lluvia de la noche (18 h de D-1 a 9 h de D) y del día D (mm)
    lat0, lon0, step   punto (0, 0) y paso de la rejilla; run (pasada, ISO)
  Enteros de 16 bits (−32768 = sin dato): temperaturas, viento y lluvia ×10, nubosidad ×100.

El workflow (harmonie.yml) los sube a la rama «harmonie-mos» con commits que se suman (sin push forzado).
"""
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

TZ = ZoneInfo("Europe/Madrid")
ARCH_RUNS = (12, 18)                 # pasadas que se archivan (hora UTC)
HOURS = (-6, -3, 0, 3, 6, 9)         # horas locales respecto a las 0 h del día previsto
AR_S, AR_N, AR_W, AR_E = 39.8, 43.0, -2.25, 0.85   # recuadro del MDT de Aragón
NODATA = -32768
SCALE = {"t2m": 10, "u10": 10, "v10": 10, "tcc": 100, "t850": 10, "tn": 10, "tx": 10, "tnn": 10, "prn": 10, "prd": 10}


def ar_index(N, W, step):
    """Filas y columnas del recuadro de Aragón dentro de un recorte con el punto (0, 0) en (N, W)."""
    r0, r1 = round((N - AR_N) / step), round((N - AR_S) / step)
    c0, c1 = round((AR_W - W) / step), round((AR_E - W) / step)
    return slice(r0, r1 + 1), slice(c0, c1 + 1)


def save_hour(sdir, hour, fields):
    """fields: {nombre: campo del recorte de Aragón}: t2m (°C), u10, v10 (m/s), tcc (0-1), t850 (°C), acc (mm)."""
    np.savez(sdir / f"ar_{hour:02d}.npz", **{k: np.asarray(v, np.float32) for k, v in fields.items()})


def _enc(k, a):
    a = np.asarray(a, np.float64) * SCALE[k]
    return np.where(np.isfinite(a), np.clip(np.round(a), -32767, 32767), NODATA).astype(np.int16)


def target_day(run_dt):
    """Día D cuya noche (desde las 18 h locales de D-1) empieza después de la pasada."""
    return run_dt.astimezone(TZ).date() + timedelta(days=1)   # 12Z (13-14 h) y 18Z (19-20 h): la noche siguiente


def build(sdir, run, out_dir):
    """Escribe runs/<D>_<HH>z.npz en out_dir si la pasada es de ARCH_RUNS. Devuelve la ruta o None."""
    r0 = datetime.strptime(run, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    if r0.hour not in ARCH_RUNS:
        return None
    D = target_day(r0)
    mid = datetime(D.year, D.month, D.day, tzinfo=TZ)   # 0 h locales de D

    def lead(t):
        return round((t.timestamp() - r0.timestamp()) / 3600)

    def load(h):
        p = sdir / f"ar_{h:02d}.npz"
        return dict(np.load(p)) if p.exists() else None

    first = load(0) or load(1)
    if first is None:
        return None
    shape = first["t2m"].shape
    nan = np.full(shape, np.nan, np.float32)
    out = {}
    snaps = [load(lead(mid + timedelta(hours=h))) for h in HOURS]
    for k in ("t2m", "u10", "v10", "tcc", "t850"):
        out[k] = np.stack([s[k] if s is not None and k in s else nan for s in snaps])
    # extremos con todas las horas del día D y de la noche
    def extreme(h0, h1, fn):
        acc = None
        for h in range(lead(mid + timedelta(hours=h0)), lead(mid + timedelta(hours=h1)) + 1):
            s = load(h)
            if s is None:
                continue
            acc = s["t2m"] if acc is None else fn(acc, s["t2m"])
        return acc if acc is not None else nan
    out["tn"], out["tx"] = extreme(0, 23, np.fmin), extreme(0, 23, np.fmax)
    out["tnn"] = extreme(-6, 9, np.fmin)

    def acc_at(h):
        s = load(max(0, lead(mid + timedelta(hours=h))))
        return s["acc"] if s is not None else nan
    out["prn"] = np.clip(acc_at(9) - acc_at(-6), 0, None) if lead(mid + timedelta(hours=-6)) >= 0 else np.clip(acc_at(9), 0, None)
    out["prd"] = np.clip(acc_at(24) - acc_at(0), 0, None)
    path = Path(out_dir) / "runs" / f"{D.isoformat()}_{r0.hour:02d}z.npz"
    path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(path, hours=np.array(HOURS, np.int16), run=np.array(run),
                        lat0=np.float64(AR_N), lon0=np.float64(AR_W), step=np.float64(0.025),
                        **{k: _enc(k, v) for k, v in out.items()})
    return path


def load_run(path):
    """Lee un runs/*.npz a flotantes (NaN = sin dato)."""
    z = np.load(path)
    out = {k: z[k] for k in ("hours", "run", "lat0", "lon0", "step")}
    for k, s in SCALE.items():
        if k in z:
            a = z[k].astype(np.float32)
            out[k] = np.where(z[k] == NODATA, np.nan, a / s)
    return out
