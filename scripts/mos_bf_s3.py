"""
AROME-Aragón, relleno hacia atrás desde el almacén abierto de Open-Meteo en AWS (EXPERIMENTAL, aislado: no lo
usa mos.py ni toca la rama «mos»). Se lanza a mano, no en Actions. Sin cuota de llamadas: lee solo el recorte
de Aragón de cada fichero .om. (Open-Meteo, CC BY 4.0; datos de Météo-France.)

  python scripts/mos_bf_s3.py --out DIR [--from AAAA-MM-DD] [--to AAAA-MM-DD] [--jobs 8]
  (necesita: omfiles, requests, numpy, pillow)

Para cada día D escribe lo mismo que mos.py en su archivo, y se reanuda donde se quedó:
  · runs/D.png + runs/D_night.npz: mínima y noche de la pasada real de la víspera (18Z; si no, 15Z o 12Z), de
    data_run/, que solo guarda unos 3 meses (desde 2026-09-09);
    runs/D_n25.npz: la noche hora a hora de AROME 0,025° (como mos_data.night25; sin capa límite ni onda larga,
    que Open-Meteo no guarda);
  · night/D.npz: noche de la serie continua data/ (plazo corto, 2024 en adelante): viento y humedad de AROME HD
    y nubes de AROME 0,025°. La mínima de esos días NO sale de aquí (sería de plazo corto, mejor que la
    previsión real): la baja scraper/aragonwx/mos_bf.py (previous_day1).
"""
import argparse
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import requests
from omfiles import OmFileReader
from PIL import Image

TZ = ZoneInfo("Europe/Madrid")
HD, M25 = "meteofrance_arome_france_hd", "meteofrance_arome_france0025"
GRID = {HD: (0.01, 1791, 2801), M25: (0.025, 717, 1121)}   # paso, filas (de S a N), columnas
LAT0, LON0 = 37.5, -12.0
N0, W0, H, W = 43.01, -2.26, 323, 313   # recorte de mos.arome_grid: fila 0 al norte, paso 0,01°
K = 5                                   # bloques de 0,05° (mos.NIGHT_K)
GEO = (N0 - (K - 1) / 2 * 0.01, W0 + (K - 1) / 2 * 0.01, 0.01 * K)
CH = 108                                # horas por fichero de data/
NIGHT_H = (21, 24, 27, 30)              # horas desde las 0 h locales de la víspera
_tl = threading.local()


class Remote:
    """Lo mínimo que pide OmFileReader.from_fsspec (size y cat_file), con caché en bloques de 4 MB: el lector
    hace cientos de peticiones pequeñas seguidas y, una a una, cada fichero tardaba minutos."""
    URL, BL = "https://openmeteo.s3.amazonaws.com/", 4 << 20

    def __init__(self):
        if not hasattr(_tl, "s"):
            _tl.s = requests.Session()
        self.s, self.c, self.n = _tl.s, {}, None

    def size(self, path):
        if self.n is None:
            r = self.s.head(self.URL + path, timeout=60)
            if r.status_code in (403, 404):
                raise FileNotFoundError(path)
            r.raise_for_status()
            self.n = int(r.headers["Content-Length"])
        return self.n

    def cat_file(self, path, start=None, end=None, **_):
        n, B = self.size(path), self.BL
        start, end = start or 0, n if end is None else end
        out = []
        for b in range(start // B, (end - 1) // B + 1):
            if b not in self.c:
                r = self.s.get(self.URL + path, headers={"Range": f"bytes={b * B}-{min(n, (b + 1) * B) - 1}"}, timeout=120)
                r.raise_for_status()
                self.c[b] = r.content
            out.append(self.c[b][max(0, start - b * B):max(0, end - b * B)])
        return b"".join(out)


def read(key, model, t0, t1):
    """Recorte de Aragón (norte arriba) × tiempo [t0, t1)."""
    st, ny, nx = GRID[model]
    if model == HD:
        r0, c0, h, w = round((N0 - (H - 1) * st - LAT0) / st), round((W0 - LON0) / st), H, W
    else:   # con margen para interpolar
        r0, r1 = int((N0 - H * 0.01 - LAT0) / st) - 1, int((N0 - LAT0) / st) + 3
        c0, c1 = int((W0 - LON0) / st) - 1, int((W0 + W * 0.01 - LON0) / st) + 3
        h, w = r1 - r0, c1 - c0
    for k in range(4):
        try:
            f = Remote()
            f.size(key)   # si no existe, FileNotFoundError
            r = OmFileReader.from_fsspec(f, key)
            if len(r.shape) == 3:
                a = np.asarray(r.read_array((slice(r0, r0 + h), slice(c0, c0 + w), slice(t0, t1))))
            else:      # ficheros antiguos: (filas·columnas, tiempo)
                a = np.asarray(r.read_array((slice(r0 * nx, (r0 + h) * nx), slice(t0, t1))))
                a = a.reshape(h, nx, -1)[:, c0:c0 + w]
            return a[::-1].astype(np.float32), (LAT0 + (r0 + h - 1) * st, LON0 + c0 * st, st)
        except FileNotFoundError:
            raise
        except Exception:   # noqa: BLE001  (red)
            if k == 3:
                raise


def block(a):
    h, w = (H // K) * K, (W // K) * K
    return a[:h, :w].reshape(h // K, K, w // K, K).mean((1, 3))


def to_block(a, geo):
    """Bilineal de la rejilla de 0,025° (suavizada 2×2) a los centros de los bloques de 0,05°."""
    n0, w0, st = geo
    b = (a[:-1, :-1] + a[1:, :-1] + a[:-1, 1:] + a[1:, 1:]) / 4
    n0, w0 = n0 - st / 2, w0 + st / 2
    fy = (n0 - (GEO[0] - np.arange(H // K) * GEO[2])) / st
    fx = ((W0 + (K - 1) / 2 * 0.01 + np.arange(W // K) * GEO[2]) - w0) / st
    j, i = np.clip(fy.astype(int), 0, b.shape[0] - 2), np.clip(fx.astype(int), 0, b.shape[1] - 2)
    ty, tx = (fy - j)[:, None], (fx - i)[None, :]
    g = lambda dj, di: b[np.ix_(j + dj, i + di)]
    return (g(0, 0) * (1 - tx) + g(0, 1) * tx) * (1 - ty) + (g(1, 0) * (1 - tx) + g(1, 1) * tx) * ty


def local0(d):
    return int(datetime(d.year, d.month, d.day, tzinfo=TZ).timestamp()) // 3600   # hora UTC (época) de las 0 h


def night_hours(d):
    b = local0(d - timedelta(days=1))
    return [b + k for k in NIGHT_H]


def save_night(path, f):
    tmp = path.with_suffix(".tmp.npz")
    np.savez_compressed(tmp, geo=np.array(GEO), **{k: np.round(v, 1 if k in ("u", "v", "ws") else 0).astype(np.float16)
                                                   for k, v in f.items()})
    tmp.replace(path)


def do_run(d, out):
    """Pasada real de la víspera. True si se ha escrito."""
    pt, pn = out / "runs" / f"{d}.png", out / "runs" / f"{d}_night.npz"
    if pt.exists() and pn.exists():
        return True
    p = d - timedelta(days=1)
    for hh in (18, 15, 12):
        base = f"data_run/{HD}/{p:%Y/%m/%d}/{hh:02d}00Z/"
        r0 = int(datetime(p.year, p.month, p.day, hh, tzinfo=timezone.utc).timestamp()) // 3600
        a, b = local0(d) - r0, local0(d) + 24 - r0
        try:
            t, _ = read(base + "temperature_2m.om", HD, a, b + 1)
            if t.shape[2] < b + 1 - a or not np.isfinite(t).all():
                continue
            hs = [h - r0 for h in night_hours(d) if h >= r0]
            V = {}
            for n, v in (("u", "wind_u_component_10m"), ("v", "wind_v_component_10m"), ("rh", "relative_humidity_2m"),
                         ("cl", "cloud_cover_low"), ("cm", "cloud_cover_mid"), ("ch", "cloud_cover_high")):
                x, _ = read(base + v + ".om", HD, hs[0], hs[-1] + 1)
                V[n] = x[:, :, [h - hs[0] for h in hs]]
        except FileNotFoundError:
            continue
        V["ws"] = np.hypot(V["u"], V["v"])
        with np.errstate(all="ignore"):
            save_night(pn, {k: block(np.nanmean(v, 2)) for k, v in V.items()})
        code = np.clip(np.round((t.min(2) + 40) * 2.5), 0, 254).astype(np.uint8)
        Image.fromarray(code, mode="L").save(pt, optimize=True)
        return True
    return False


HL25 = (18, 20, 22, 24, 26, 28, 30)   # mos_data.NIGHT_HL
BOX25 = (39.4, -2.7, 43.4, 1.3)        # mos_data.BOX25 (S, W, N, E)


def read25(key, steps):
    """{paso: campo BOX25, norte arriba} de un fichero de data_run/ de AROME 0,025°."""
    st, _, _ = GRID[M25]
    S, W_, N, E = BOX25
    r0, r1 = round((S - LAT0) / st), round((N - LAT0) / st) + 1
    c0, c1 = round((W_ - LON0) / st), round((E - LON0) / st) + 1
    for k in range(4):
        try:
            f = Remote()
            f.size(key)
            r = OmFileReader.from_fsspec(f, key)
            a = np.asarray(r.read_array((slice(r0, r1), slice(c0, c1), slice(min(steps), max(steps) + 1))))[::-1]
            return {s: a[..., s - min(steps)].astype(np.float32) for s in steps}
        except FileNotFoundError:
            raise
        except Exception:   # noqa: BLE001
            if k == 3:
                raise


def do_n25(d, out):
    """Los rasgos de mos_data.night25 con la pasada de la víspera."""
    pn = out / "runs" / f"{d}_n25.npz"
    if pn.exists():
        return True
    p = d - timedelta(days=1)
    for hh in (18, 15, 12):
        base = f"data_run/{M25}/{p:%Y/%m/%d}/{hh:02d}00Z/"
        r0 = int(datetime(p.year, p.month, p.day, hh, tzinfo=timezone.utc).timestamp()) // 3600
        st = {h: local0(p) + h - r0 for h in HL25}   # como night25: medianoche local de la víspera + h
        st = {h: s for h, s in st.items() if s >= 1}
        try:
            R = {}
            for n, v in (("t2", "temperature_2m"), ("rh", "relative_humidity_2m"), ("u", "wind_u_component_10m"),
                         ("v", "wind_v_component_10m"), ("cl", "cloud_cover_low"), ("cm", "cloud_cover_mid"),
                         ("ch", "cloud_cover_high"), ("t100", "temperature_100m")):
                x = read25(base + v + ".om", list(st.values()))
                R[n] = {h: x[s] for h, s in st.items()}
        except FileNotFoundError:
            continue
        g = {h: np.log(np.clip(R["rh"][h], 1, 100) / 100) + 17.62 * R["t2"][h] / (243.12 + R["t2"][h]) for h in st}
        td = {h: 243.12 * g[h] / (17.62 - g[h]) for h in st}
        hh_ = [h for h in st if h >= 20]
        ws = {h: np.hypot(R["u"][h], R["v"][h]) for h in hh_}
        cld = {h: np.maximum(np.maximum(R["cl"][h], 0.8 * R["cm"][h]), 0.4 * R["ch"][h]) / 100 for h in hh_}
        m = lambda f: np.mean([f(h) for h in hh_], 0)
        o = {"rad": m(lambda h: (1 - np.clip(cld[h], 0, 1)) * np.exp(-ws[h] / 3)), "calm": m(lambda h: ws[h] < 1.5),
             "clear": m(lambda h: cld[h] < 0.3), "ws_mean": m(lambda h: ws[h]), "ws_min": np.min([ws[h] for h in hh_], 0),
             "cloud_mean": m(lambda h: cld[h]), "u": m(lambda h: R["u"][h]), "v": m(lambda h: R["v"][h]),
             "cl_dawn": R["cl"][30] / 100, "tdd_dawn": R["t2"][30] - td[30], "td_dawn": td[30],
             "inv": np.mean([R["t100"][h] - R["t2"][h] for h in (22, 26, 30)], 0), "inv_dawn": R["t100"][30] - R["t2"][30]}
        for h in (18, 20, 22):
            o[f"t{h}"] = R["t2"].get(h, np.full_like(td[30], np.nan))
            o[f"td{h}"] = td.get(h, np.full_like(td[30], np.nan))
        tmp = pn.with_suffix(".tmp.npz")
        np.savez_compressed(tmp, geo=np.array((BOX25[2], BOX25[1], 0.025)), **{k: v.astype(np.float16) for k, v in o.items()})
        tmp.replace(pn)
        return True
    return False


def do_chunk(c, days, out):
    """Noches de data/ cuyas horas tocan el fichero c: devuelve {(día, variable): {hora: campo}}."""
    need = {}
    for d in days:
        for h in night_hours(d):
            if h // CH == c:
                need.setdefault(d, []).append(h)
    if not need:
        return {}
    res = {}
    try:
        u, _ = read(f"data/{HD}/wind_u_component_10m/chunk_{c}.om", HD, 0, CH)
        v, _ = read(f"data/{HD}/wind_v_component_10m/chunk_{c}.om", HD, 0, CH)
        rh, _ = read(f"data/{HD}/relative_humidity_2m/chunk_{c}.om", HD, 0, CH)
        cl = {n: read(f"data/{M25}/cloud_cover_{x}/chunk_{c}.om", M25, 0, CH) for n, x in (("cl", "low"), ("cm", "mid"), ("ch", "high"))}
    except FileNotFoundError as e:
        print(f"  fichero {c}: falta {e}", flush=True)
        return {}
    for d, hs in need.items():
        for h in hs:
            k = h % CH
            f = {"u": block(u[..., k]), "v": block(v[..., k]), "ws": block(np.hypot(u[..., k], v[..., k])), "rh": block(rh[..., k])}
            f.update({n: to_block(a[..., k], g) for n, (a, g) in cl.items()})
            res[(d, h)] = f
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--from", dest="d0", type=date.fromisoformat, default=date(2024, 1, 17))
    ap.add_argument("--to", dest="d1", type=date.fromisoformat, default=date.today() - timedelta(days=1))
    ap.add_argument("--runs-from", type=date.fromisoformat, default=date(2026, 9, 10))
    ap.add_argument("--jobs", type=int, default=8)
    a = ap.parse_args()
    for s in ("runs", "night"):
        (a.out / s).mkdir(parents=True, exist_ok=True)
    allday = [a.d0 + timedelta(days=k) for k in range((a.d1 - a.d0).days + 1)]
    with ThreadPoolExecutor(a.jobs) as ex:
        rd = [d for d in allday if d >= a.runs_from]
        ok = list(ex.map(lambda d: do_run(d, a.out), rd))
        print(f"pasadas reales: {sum(ok)}/{len(rd)}; faltan {[str(d) for d, o in zip(rd, ok) if not o]}", flush=True)
        ok = list(ex.map(lambda d: do_n25(d, a.out), rd))
        print(f"noche 0,025: {sum(ok)}/{len(rd)}; faltan {[str(d) for d, o in zip(rd, ok) if not o]}", flush=True)
        todo = [d for d in allday if not (a.out / "night" / f"{d}.npz").exists()]
        cs = sorted({h // CH for d in todo for h in night_hours(d)})
        acc, left = {}, {d: set(night_hours(d)) for d in todo}
        bad = []
        for n, (c, res) in enumerate(zip(cs, ex.map(lambda c: do_chunk(c, todo, a.out), cs)), 1):
            acc.update(res)
            for d in [d for d in left if max(left[d]) // CH <= c]:   # ya han pasado todos sus ficheros
                F = [acc.pop((d, h), None) for h in sorted(left.pop(d))]
                if any(f is None for f in F):
                    bad.append(str(d))
                    continue
                m = {k: np.mean([f[k] for f in F], 0) for k in F[0]}
                if all(np.isfinite(x).all() for x in m.values()):
                    save_night(a.out / "night" / f"{d}.npz", m)
                else:
                    bad.append(str(d))
            if n % 10 == 0 or n == len(cs):
                print(f"  noches: fichero {n}/{len(cs)}", flush=True)
        print(f"noches: {len(list((a.out / 'night').glob('*.npz')))} días; sin datos {bad}", flush=True)


if __name__ == "__main__":
    main()
