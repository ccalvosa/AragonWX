"""
Fase de la precipitación en superficie (lluvia / aguanieve / nieve) para la capa del radar, al
estilo del «Rain or Snow» del Servei Meteorològic de Catalunya (Casellas et al. 2021,
doi:10.1016/j.jhydrol.2020.125780 y doi:10.1002/qj.4121).

El radar (polarización simple) solo dice dónde precipita; la fase sale de las estaciones:
  1. Ta y Td de cada estación (Td de Ta y HR, Magnus con los coeficientes de Lawrence 2005).
  2. Regresión lineal con la altitud + IDW de los residuos, a una rejilla de 0,01° (~1 km).
  3. Tw de cada celda con la ecuación psicrométrica y la presión de su altitud.
  4. Fase con los umbrales de Tw (DT-Tw), con Koistinen-Saltikoff (DT-KS) o con los dos.

Publica en out/fase/ una rejilla por cada 10 min de las últimas 24 h (f_AAAAMMDDTHHMM.png, escala de
grises: 0 sin clasificar, 1 lluvia, 2 aguanieve, 3 nieve; +4 si es incierta) y manifest.json. La web
(js/radar.js) la cruza con cada celda del radar, ya filtrada de ecos fijos, y elige la paleta.

    python -m aragonwx.fase_precip --out ../out

Código propio: de pyPROS (Meteocat, GPL-3.0) solo se han contrastado las fórmulas.
"""
import argparse
import datetime as dt
import hashlib
import json
import sys
import zlib
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]

CONFIG = {
    # --- rutas ---
    "mdt": ROOT / "assets" / "dem_es",          # .json + .png
    "carpeta": "fase",                          # dentro de --out
    # --- estaciones ---
    # Td/HR solo de redes oficiales. Las de aficionado se probaron el 20-12-2026 (validación cruzada en
    # las oficiales): Td empeora (EAM 0,81 -> 0,95 °C) y Ta, por encima de 1000 m, también.
    "fuentes_td": ("AEMET", "SAIH", "SIAR"),
    "fuentes_ta": ("AEMET", "SAIH", "SIAR", "CYNP"),
    "usar_aficionados_ta": False,
    "fuentes_aficionados": ("WU", "WC", "WL", "MC", "ECOWITT"),
    "ventana_min": 30,                          # ± min alrededor de la hora; la más cercana por estación
    "ta_rango": (-35.0, 48.0),                  # °C
    "td_rango": (-50.0, 32.0),                  # °C
    "hr_rango": (5.0, 100.0),                   # %
    "min_estaciones": 10,                       # con menos no hay campo
    # --- rejilla e interpolación ---
    "caja": (39.46, -3.70, 43.90, 2.60),        # S, O, N, E: alcance del radar (el MDT acaba en 43,9°N)
    "paso": 0.01,                               # grados (múltiplo del paso del MDT)
    "pred_latlon": False,                       # latitud y longitud como predictores, además de la altitud
    "idw_potencia": 2.0,
    "idw_suavizado_km": 0.1,                    # evita dividir por 0; casi exacto en la estación
    # --- incertidumbre ---
    "incierta_km": 30.0,                        # X: estación con Td más cercana
    "incierta_m": 300.0,                        # Y: margen sobre el rango de altitudes de las estaciones
    # --- psicrometría ---
    "psicrometro": 6.62e-4,                     # 1/°C, psicrómetro ventilado
    # --- clasificación ---
    "esquema": "dt_tw",                         # dt_tw | dt_ks | combinado
    # °C: nieve si Tw <= ; lluvia si Tw >= . Subidos de 0,7 y 1,0 (Casellas et al.) el 20-12-2026: nevaba en Jaca
    # y el esquema daba lluvia con Tw de 1,1 °C. Ajuste con un solo episodio.
    "tw_nieve": 1.2, "tw_lluvia": 1.5,
    "ks_nieve": 0.58, "ks_lluvia": 0.40,        # p(nieve): nieve si >= ; lluvia si <=
    # --- radar y colores (los usa la web) ---
    "dbz_min": 10.0,
    "paleta_nieve": ((5, "#FFC6E6"), (40, "#5B0A91")),
    "paleta_aguanieve": ((5, "#FFE680"), (40, "#E8590C")),
    "pintar_aguanieve": True,                   # False: el aguanieve se pinta con la paleta de lluvia
    "color_sin_clasificar": "#868E96",          # ecos por debajo de dbz_min
    "trama": {"periodo": 8, "ancho": 4, "alfa": 0.25},   # celdas inciertas: rayas diagonales (px) más transparentes
    # --- archivo ---
    "paso_min": 10, "horas": 24,
    "rehacer": 6,                               # las últimas casillas se rehacen: aún llegan datos
    "max_por_pasada": 60,                       # ~1 s cada una; relleno de lo que falte, de lo más reciente hacia atrás
}
LLUVIA, AGUANIEVE, NIEVE, INCIERTA = 1, 2, 3, 4

# Magnus con los coeficientes de Alduchov y Eskridge que recomienda Lawrence (2005)
A1, B1, C1 = 17.625, 243.04, 6.1094


# ---------- termodinámica (todo vectorizado) ----------
def es(t):
    """Presión de vapor saturante sobre agua (hPa)."""
    return C1 * np.exp(A1 * t / (B1 + t))


def td_de_hr(ta, hr):
    g = np.log(np.asarray(hr, float) / 100) + A1 * ta / (B1 + ta)
    return B1 * g / (A1 - g)


def hr_de_td(ta, td):
    return 100 * es(td) / es(ta)


def presion(z):
    """Presión (hPa) de la atmósfera estándar a la altitud z (m)."""
    return 1013.25 * (1 - 2.25577e-5 * np.asarray(z, float)) ** 5.25588


def tw_psicro(ta, td, p, a=None, tol=1e-4, itmax=30):
    """Tw (°C): e(Td) = es(Tw) − A·p·(Ta − Tw), con Newton desde la media de Ta y Td."""
    a = CONFIG["psicrometro"] if a is None else a
    ta, td, p = np.broadcast_arrays(*(np.asarray(x, float) for x in (ta, td, p)))
    e, tw = es(td), (ta + td) / 2
    for _ in range(itmax):
        s = es(tw)
        d = (s - a * p * (ta - tw) - e) / (s * A1 * B1 / (B1 + tw) ** 2 + a * p)
        tw = tw - d
        if np.abs(d).max() < tol:
            break
    return np.clip(tw, np.minimum(td, ta), ta)


def p_nieve(ta, hr):
    """Probabilidad de nieve de Koistinen y Saltikoff."""
    return 1 - 1 / (1 + np.exp(np.clip(22 - 2.7 * np.asarray(ta, float) - 0.2 * np.asarray(hr, float), -60, 60)))


# ---------- clasificación ----------
def fase_tw(tw, cfg=CONFIG):
    return np.where(tw <= cfg["tw_nieve"], NIEVE, np.where(tw >= cfg["tw_lluvia"], LLUVIA, AGUANIEVE)).astype(np.uint8)


def fase_ks(ta, hr, cfg=CONFIG):
    p = p_nieve(ta, hr)
    return np.where(p >= cfg["ks_nieve"], NIEVE, np.where(p <= cfg["ks_lluvia"], LLUVIA, AGUANIEVE)).astype(np.uint8)


def clasifica(ta, hr, tw, cfg=CONFIG):
    """Fase con el esquema de cfg. «combinado»: la de los dos si coinciden; si no, aguanieve."""
    q = cfg["esquema"]
    if q == "dt_tw":
        return fase_tw(tw, cfg)
    if q == "dt_ks":
        return fase_ks(ta, hr, cfg)
    if q == "combinado":
        a, b = fase_tw(tw, cfg), fase_ks(ta, hr, cfg)
        return np.where(a == b, a, AGUANIEVE).astype(np.uint8)
    raise ValueError(f"esquema desconocido: {q}")


# ---------- rejilla ----------
def rejilla(cfg=CONFIG):
    """{lat, lon, z}: centros de celda y altitud media del MDT en cada una."""
    meta = json.loads(Path(f"{cfg['mdt']}.json").read_text())
    im = np.asarray(Image.open(f"{cfg['mdt']}.png").convert("RGB"), np.int32)
    z = im[..., 0] * 256 + im[..., 1] - meta["offset"]
    s, w, n, e = cfg["caja"]
    _, mw, mn, _ = meta["bbox"]
    k = round(cfg["paso"] / meta["step"])
    if k < 1 or abs(k * meta["step"] - cfg["paso"]) > 1e-9:
        raise ValueError("el paso debe ser múltiplo del paso del MDT")
    r0, c0 = round((mn - n) / meta["step"]), round((w - mw) / meta["step"])
    nr, nc = round((n - s) / cfg["paso"]), round((e - w) / cfg["paso"])
    z = z[r0:r0 + nr * k, c0:c0 + nc * k]
    if min(r0, c0) < 0 or z.shape != (nr * k, nc * k):
        raise ValueError("la caja se sale del MDT")
    z = np.maximum(z, 0).reshape(nr, k, nc, k).mean((1, 3))
    return {"lat": n - (np.arange(nr) + 0.5) * cfg["paso"], "lon": w + (np.arange(nc) + 0.5) * cfg["paso"], "z": z}


def _km(la1, lo1, la2, lo2):
    return np.hypot((la1 - la2) * 111.2, (lo1 - lo2) * 111.2 * np.cos(np.radians((la1 + la2) / 2)))


class Nucleo:
    """Pesos del IDW de cada estación en cada celda. Se calculan una vez y sirven para todas las horas."""

    def __init__(self, la, lo, G, cfg=CONFIG):
        self.cfg, self.G, self.la, self.lo = cfg, G, np.asarray(la, float), np.asarray(lo, float)
        LA, LO = np.meshgrid(G["lat"], G["lon"], indexing="ij")
        self.LA, self.LO = LA, LO
        self.K = np.empty((LA.size, len(self.la)), np.float32)
        for j in range(len(self.la)):
            d = _km(LA, LO, self.la[j], self.lo[j]).ravel()
            self.K[:, j] = (d * d + cfg["idw_suavizado_km"] ** 2) ** (-cfg["idw_potencia"] / 2)

    def _x(self, la, lo, z):
        return np.stack([np.ones_like(z), z / 1000] + ([la - 41.7, lo + 0.5] if self.cfg["pred_latlon"] else []), -1)

    def campo(self, idx, z, v):
        """Regresión múltiple (altitud; lat/lon opcionales) + IDW de los residuos con las estaciones idx."""
        X = self._x(self.la[idx], self.lo[idx], z)
        beta = np.linalg.lstsq(X, v, rcond=None)[0]
        r, m = np.zeros(len(self.la), np.float32), np.zeros(len(self.la), np.float32)
        r[idx], m[idx] = v - X @ beta, 1
        return self._x(self.LA, self.LO, self.G["z"]) @ beta + ((self.K @ r) / (self.K @ m)).reshape(self.LA.shape)

    def distancia(self, idx):
        """Distancia (km) de cada celda a la estación más cercana de idx."""
        k = self.K[:, idx].max(1).astype(float).reshape(self.LA.shape)
        return np.sqrt(np.maximum(k ** (-2 / self.cfg["idw_potencia"]) - self.cfg["idw_suavizado_km"] ** 2, 0))


# ---------- estaciones ----------
def carga(datos: Path):
    """Estaciones y series de 24 h: AEMET de obs10.json y las demás de series.json."""
    now, obs, ser = (json.loads((datos / f"{n}.json").read_text()) for n in ("now", "obs10", "series"))
    ix = {c: i for i, c in enumerate(now["cols"])}
    t_obs = dt.datetime.fromisoformat(obs["t0"].replace("Z", "+00:00")).timestamp()
    est = []
    for r in now["rows"]:
        if r[ix["lat"]] is None or r[ix["alt"]] is None:
            continue
        e = {"id": r[ix["id"]], "src": r[ix["src"]], "name": r[ix["name"]], "lat": r[ix["lat"]], "lon": r[ix["lon"]],
             "alt": float(r[ix["alt"]]), "mala": "D" in (r[ix["q"]] or "----")[:2]}   # temperatura «Deficiente» en el editor
        if e["src"] == "AEMET":
            v, t0, step, div = obs["data"].get(e["id"]), t_obs, obs["step"], 1
        else:
            v, t0, step, div = ser["v"].get(e["id"]), ser["t0"], ser["step"], 10
        if v and v.get("ta"):
            est.append({**e, "ta": v["ta"], "hr": v.get("hr") or [], "t0": t0, "step": step, "div": div})
    return est, now["ts"]


def observaciones(est, t, cfg=CONFIG):
    """Ta y Td de cada estación en la lectura más cercana a t dentro de la ventana, con su control de calidad."""
    S, W, N, E = cfg["caja"]
    f_ta = set(cfg["fuentes_ta"]) | (set(cfg["fuentes_aficionados"]) if cfg["usar_aficionados_ta"] else set())
    out = []
    for e in est:
        con_td = e["src"] in cfg["fuentes_td"]
        if e["mala"] or not (con_td or e["src"] in f_ta) or not (S <= e["lat"] <= N and W <= e["lon"] <= E):
            continue
        k0, m = (t - e["t0"]) / e["step"], cfg["ventana_min"] * 60 / e["step"]
        ks = sorted(range(max(0, int(np.ceil(k0 - m))), min(len(e["ta"]), int(np.floor(k0 + m)) + 1)), key=lambda k: abs(k - k0))
        ta = td = hr = tk = None
        for k in ks:
            x = e["ta"][k]
            if x is None or not cfg["ta_rango"][0] <= x / e["div"] <= cfg["ta_rango"][1]:
                continue
            h = e["hr"][k] if con_td and k < len(e["hr"]) else None
            if h is not None and cfg["hr_rango"][0] <= h <= cfg["hr_rango"][1]:
                d = float(td_de_hr(x / e["div"], h))
                if cfg["td_rango"][0] <= d <= cfg["td_rango"][1] and d <= x / e["div"] + 1e-6:
                    ta, td, hr, tk = x / e["div"], d, h, k   # Ta y HR de la misma lectura
                    break
            if ta is None:
                ta, tk = x / e["div"], k   # se sigue buscando una con HR
        if ta is not None and (e["src"] in f_ta or td is not None):
            out.append({**{q: e[q] for q in ("id", "src", "name", "lat", "lon", "alt")}, "ta": ta, "td": td, "hr": hr,
                        "t": e["t0"] + tk * e["step"]})
    return out


def campos(obs, G, cfg=CONFIG, nucleo=None, pos=None):
    """Campos ta, td, hr, tw, fase (1-3) e incierta (bool) en la rejilla, o None si faltan estaciones.
    nucleo y pos ({id: columna}) evitan recalcular los pesos en cada hora."""
    if sum(o["td"] is not None for o in obs) < cfg["min_estaciones"]:
        return None
    if nucleo is None:
        nucleo = Nucleo([o["lat"] for o in obs], [o["lon"] for o in obs], G, cfg)
        pos = {o["id"]: k for k, o in enumerate(obs)}
    con = [o for o in obs if o["td"] is not None]
    col = lambda L, q: np.array([o[q] for o in L], float)
    idx = lambda L: np.array([pos[o["id"]] for o in L])
    alt = col(con, "alt")
    ta = nucleo.campo(idx(obs), col(obs, "alt"), col(obs, "ta"))
    td = np.minimum(nucleo.campo(idx(con), alt, col(con, "td")), ta)
    hr, tw = hr_de_td(ta, td), tw_psicro(ta, td, presion(G["z"]))
    inc = ((nucleo.distancia(idx(con)) > cfg["incierta_km"])
           | (G["z"] < alt.min() - cfg["incierta_m"]) | (G["z"] > alt.max() + cfg["incierta_m"]))
    return {"ta": ta, "td": td, "hr": hr, "tw": tw, "fase": clasifica(ta, hr, tw, cfg), "incierta": inc}


# ---------- publicación ----------
def publico(cfg=CONFIG):
    """Lo que necesita la web (rejilla, umbrales y colores)."""
    s, w, n, e = cfg["caja"]
    return {"grid": {"n": n, "w": w, "step": cfg["paso"], "rows": round((n - s) / cfg["paso"]), "cols": round((e - w) / cfg["paso"])},
            **{k: cfg[k] for k in ("esquema", "tw_nieve", "tw_lluvia", "ks_nieve", "ks_lluvia", "dbz_min", "paleta_nieve",
                                   "paleta_aguanieve", "pintar_aguanieve", "color_sin_clasificar", "trama", "ventana_min",
                                   "incierta_km", "incierta_m")}}


def firma(cfg=CONFIG):
    return hashlib.sha1(json.dumps(cfg, sort_keys=True, default=str).encode()).hexdigest()[:10]


def run(out: Path, cfg=CONFIG):
    d = out / cfg["carpeta"]
    d.mkdir(parents=True, exist_ok=True)
    mp = d / "manifest.json"
    man = json.loads(mp.read_text()) if mp.exists() else {}
    prev = man.get("frames", {}) if man.get("cfg") == firma(cfg) else {}
    est, now = carga(out)
    paso = cfg["paso_min"] * 60
    fin = int(now // paso) * paso
    horas = [fin - k * paso for k in range(cfg["horas"] * 3600 // paso)]
    nom = lambda t: dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime("%Y%m%dT%H%M")
    frames = {nom(t): prev[nom(t)] for t in horas if nom(t) in prev and (d / f"f_{nom(t)}.png").exists()}
    pend = [t for k, t in enumerate(horas) if k < cfg["rehacer"] or nom(t) not in frames][:cfg["max_por_pasada"]]
    G = rejilla(cfg)
    todas = {t: observaciones(est, t, cfg) for t in pend}
    usadas = {o["id"]: o for obs in todas.values() for o in obs}
    pos = {i: k for k, i in enumerate(usadas)}
    nuc = Nucleo([o["lat"] for o in usadas.values()], [o["lon"] for o in usadas.values()], G, cfg) if usadas else None
    for t, obs in todas.items():
        c = campos(obs, G, cfg, nuc, pos)
        if c is None:
            frames.pop(nom(t), None)
            continue
        p = d / f"f_{nom(t)}.png"
        Image.fromarray((c["fase"] + INCIERTA * c["incierta"]).astype(np.uint8), "L").save(p, optimize=True)
        ts = [o["t"] for o in obs]
        frames[nom(t)] = {"v": f"{zlib.crc32(p.read_bytes()):08x}", "n": len(obs), "ntd": sum(o["td"] is not None for o in obs),
                          "t": int(np.median(ts))}
    for p in d.glob("f_*.png"):
        if p.stem[2:] not in frames:
            p.unlink()
    mp.write_text(json.dumps({"generated": int(now), "cfg": firma(cfg), **publico(cfg), "frames": dict(sorted(frames.items()))},
                             separators=(",", ":")))
    print(f"fase: {len(pend)} rejillas calculadas, {len(frames)} publicadas, esquema {cfg['esquema']}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, help="carpeta con now.json, obs10.json y series.json")
    run(Path(ap.parse_args().out))


if __name__ == "__main__":
    sys.exit(main())
