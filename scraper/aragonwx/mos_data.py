"""
Datos de entrada del proyecto AROME-Aragón v3 (además de lo que ya lee mos.py):

  · Satélite (EUMETSAT, MSG 0°: máscara de nubes «clm» y altura de la cima «cth», cada 15 min y con archivo
    desde 2020, por WMS): nubes bajas y niebla. La niebla «en el suelo» se baja al MDT: un píxel de 250 m
    está en niebla si hay nube baja encima (cima ≤ LOW_TOP m) y su altitud queda por debajo de la cima.
  · Nieve en el suelo (NOAA IMS, 1 km, diario, en estereográfica polar): fracción de nieve en el MDT.
  · AROME 0,025° (lo que no publica el de 0,01°): temperatura a 100 m sobre el suelo (inversión prevista),
    punto de rocío, altura de la capa límite, onda larga descendente, nubes y viento cada 2 h de la noche.
  · Temperatura y humedad de la tarde en todas las estaciones (series.json, 24 h cada 10 min).
"""
import gzip
import io
import math
import re
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import numpy as np

from .common import log

TZ = ZoneInfo("Europe/Madrid")
EUM = "https://view.eumetsat.int/geoserver/ows"
SAT_BOX = (39.8, -2.25, 43.0, 0.85)          # S, W, N, E (el del MDT)
SAT_W, SAT_H = 155, 160                       # ≈ 0,02°: más fino que el píxel de MSG (≈ 3-4 km aquí)
LOW_TOP = 2200                                # m: cima de nube baja (nieblas y estratos)
IMS_URL = "https://noaadata.apps.nsidc.org/NOAA/G02156/GIS/1km/{y}/ims{y}{j:03d}_1km_GIS_v1.3.tif.gz"
BOX25 = (39.4, -2.7, 43.4, 1.3)               # recorte de AROME 0,025° (S, W, N, E)


def http():
    from . import arome as A
    return A.http


# ------------------------------------------------------------------ satélite
_LUT = None


def _cth_lut():
    """Colores de la leyenda de «cth» → altura (m). La barra va de x≈153 (320 m) a x≈611 (16000 m)."""
    global _LUT
    if _LUT is None:
        from PIL import Image
        r = http().get(EUM, params={"service": "WMS", "request": "GetLegendGraphic", "version": "1.3.0",
                                    "format": "image/png", "layer": "msg_fes:cth"}, timeout=60)
        r.raise_for_status()
        L = np.asarray(Image.open(io.BytesIO(r.content)).convert("RGB")).astype(np.int32)
        xs = np.arange(150, 636)
        cols = L[20, xs]
        h = 320 + (xs - 153) * (16000 - 320) / (611 - 153)
        _LUT = (cols, np.clip(h, 0, 17000))
    return _LUT


def _getmap(layer, when):
    from PIL import Image
    S, W, N, E = SAT_BOX
    import time
    for k in range(5):   # el servidor de EUMETSAT da 503 a ratos: se reintenta
        r = http().get(EUM, params={"service": "WMS", "request": "GetMap", "version": "1.3.0", "styles": "",
                                    "crs": "EPSG:4326", "bbox": f"{S},{W},{N},{E}", "width": SAT_W, "height": SAT_H,
                                    "layers": layer, "format": "image/png", "time": when}, timeout=90)
        if r.status_code not in (502, 503, 504):
            break
        time.sleep(2 + 4 * k)
    r.raise_for_status()
    if not r.headers.get("content-type", "").startswith("image"):
        raise RuntimeError(f"{layer} {when}: no es una imagen")
    return np.asarray(Image.open(io.BytesIO(r.content)).convert("RGB")).astype(np.int32)


def sat_lowcloud(when):
    """(cloud, top) a SAT_H×SAT_W: cloud 1 nube / 0 despejado / nan sin dato; top: altura de la cima (m,
    nan si no hay nube o no se sabe). when: '2026-12-12T06:00:00Z'."""
    clm = _getmap("msg_fes:clm", when)
    cth = _getmap("msg_fes:cth", when)
    white = (clm > 230).all(-1)
    clear = (clm[..., 1] > 150) & (clm[..., 0] < 80) & (clm[..., 2] < 80)   # verde: despejado (tierra)
    water = (clm[..., 2] > 200) & (clm[..., 0] < 80) & (clm[..., 1] < 80)   # azul: despejado (agua)
    cloud = np.where(white, 1.0, np.where(clear | water, 0.0, np.nan)).astype(np.float32)
    cols, hs = _cth_lut()
    flat = cth.reshape(-1, 3)
    blank = (flat > 245).all(-1)
    d = ((flat[:, None, :] - cols[None, :, :]) ** 2).sum(-1)
    k = d.argmin(1)
    top = np.where(blank | (d[np.arange(len(k)), k] > 1500), np.nan, hs[k]).reshape(SAT_H, SAT_W).astype(np.float32)
    return cloud, top


def fog_on_dem(cloud, top, G, margin=50.0):
    """Niebla en el suelo en cada píxel del MDT: 1 (nube baja y el píxel por debajo de su cima), 0 (despejado
    o por encima del mar de nubes), nan (nube media/alta o sin dato: no se sabe qué hay debajo)."""
    S, W, N, E = SAT_BOX
    r = np.clip(((N - G.lat) / (N - S) * SAT_H).astype(int), 0, SAT_H - 1)
    c = np.clip(((G.lon - W) / (E - W) * SAT_W).astype(int), 0, SAT_W - 1)
    cl = cloud[r][:, c]
    tp = top[r][:, c]
    low = (cl == 1) & np.isfinite(tp) & (tp <= LOW_TOP)
    out = np.full(G.z.shape, np.nan, np.float32)
    out[cl == 0] = 0
    out[low & (G.z <= tp + margin)] = 1
    out[low & (G.z > tp + margin)] = 0     # por encima de la niebla: despejado
    return out


# Horas (UTC) para juzgar la niebla: las primeras de luz. De noche la máscara de nubes de MSG confunde la
# niebla con el suelo frío (el 4-12-2026 daba despejado el Ebro a las 4 y 6 UTC y nube baja de 8 a 10).
# Una niebla que sigue a esas horas estaba ya al amanecer (casi nunca se forma después de salir el sol).
FOG_HOURS = (8, 9, 10)


def sat_fog_day(day, G, hours=FOG_HOURS):
    """Niebla en el suelo la madrugada de «day» (UTC de esas horas): fracción de las horas con niebla en cada
    píxel del MDT (nan si ninguna hora se pudo juzgar), la de la última hora (amanecer) y la cima media."""
    acc, n, last, tops = None, None, None, []
    for h in hours:
        when = f"{day.isoformat()}T{h:02d}:00:00Z"
        try:
            cl, tp = sat_lowcloud(when)
        except Exception as e:   # noqa: BLE001
            log(f"  MOS satélite {when}: {e}")
            continue
        f = fog_on_dem(cl, tp, G)
        ok = np.isfinite(f)
        acc = np.where(ok, f, 0) if acc is None else acc + np.where(ok, f, 0)
        n = ok.astype(np.float32) if n is None else n + ok
        last = f
        lowtops = tp[(cl == 1) & np.isfinite(tp) & (tp <= LOW_TOP)]
        if lowtops.size:
            tops.append(float(np.median(lowtops)))
    if acc is None:
        return None
    frac = np.where(n > 0, acc / np.maximum(n, 1), np.nan).astype(np.float32)
    return frac, last, (float(np.median(tops)) if tops else None)


# ------------------------------------------------------------------ nieve (NOAA IMS)
def ims_snow(day, G):
    """Fracción de nieve (0-1) en el MDT el día «day» (IMS 1 km). None si no está."""
    from pyproj import Transformer
    j = day.timetuple().tm_yday
    r = http().get(IMS_URL.format(y=day.year, j=j), timeout=120, stream=True)
    if r.status_code != 200:
        return None
    raw = r.content
    tr = Transformer.from_crs("EPSG:4326", "+proj=stere +lat_0=90 +lat_ts=60 +lon_0=-80 +a=6378137 +b=6356257 +units=m",
                              always_xy=True)
    # filas y columnas de IMS de cada píxel del MDT (en una rejilla gruesa y se repite)
    lon2, lat2 = np.meshgrid(G.lon[::4], G.lat[::4])
    x, y = tr.transform(lon2, lat2)
    col = np.floor((x + 12288000) / 1000).astype(int)
    row = np.floor((12288000 - y) / 1000).astype(int)
    r0, r1 = int(row.min()), int(row.max())
    c0, c1 = int(col.min()), int(col.max())
    W = 24576
    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as f:
        f.seek(8 + r0 * W)
        block = np.frombuffer(f.read((r1 - r0 + 1) * W), np.uint8).reshape(-1, W)[:, c0:c1 + 1]
    v = block[row - r0, col - c0]
    snow = (v == 4).astype(np.float32)
    snow[v == 0] = np.nan
    # a la rejilla del MDT (se repite cada bloque de 4)
    out = np.repeat(np.repeat(snow, 4, 0), 4, 1)[:G.H, :G.Wd]
    return out


# ------------------------------------------------------------------ AROME 0,025°
def _decode25(content):
    """Campo de un mensaje GRIB de AROME 0,025° recortado a BOX25: (campo, (N0, W0, paso))."""
    import tempfile
    import pygrib
    with tempfile.NamedTemporaryFile(suffix=".grib2") as t:
        t.write(content)
        t.flush()
        m = pygrib.open(t.name).message(1)
        v = m.values
        la1, lo1, dj, di = m["latitudeOfFirstGridPointInDegrees"], m["longitudeOfFirstGridPointInDegrees"], \
            m["jDirectionIncrementInDegrees"], m["iDirectionIncrementInDegrees"]
        scan_north = m["jScansPositively"] == 1
    if lo1 > 180:
        lo1 -= 360
    v = np.asarray(v, dtype=np.float32)
    if scan_north:   # primera fila al sur: se da la vuelta
        v = v[::-1]
        la1 = la1 + (v.shape[0] - 1) * dj
    S, W, N, E = BOX25
    r0, r1 = int(round((la1 - N) / dj)), int(round((la1 - S) / dj)) + 1
    c0, c1 = int(round((W - lo1) / di)), int(round((E - lo1) / di)) + 1
    return v[r0:r1, c0:c1], (la1 - r0 * dj, lo1 + c0 * di, di)


def _files25(run, pk):
    from . import arome as A
    out = {}
    for k, (sz, _) in A.list_keys(f"pnt/{run}/arome/0025/{pk}/").items():
        m = re.search(r"__(\d+)H(\d+)H__", k)
        if m:
            out[(int(m.group(1)), int(m.group(2)))] = (f"{A.BUCKET}/{k}", sz)
    return out


_TAB = {}
HEAD = 300


def parse_head(b):
    """(clave, paso en h, tipo de nivel, nivel) de la cabecera de un mensaje GRIB2 (≥ HEAD bytes)."""
    if b[:4] != b"GRIB" or b[7] != 2:
        raise ValueError("no es GRIB2")
    disc, p = b[6], 16
    ref = key = None
    while p + 5 <= len(b):
        L = int.from_bytes(b[p:p + 4], "big")
        sec = b[p + 4]
        s = b[p:p + L]
        if sec == 1 and len(s) >= 19:
            ref = datetime(int.from_bytes(s[12:14], "big"), s[14], s[15], s[16], s[17], tzinfo=timezone.utc)
        elif sec == 4:
            tmpl = int.from_bytes(s[7:9], "big")
            key = (disc, s[9], s[10])
            unit, fstep = s[17], int.from_bytes(s[18:22], "big")
            typ, sc, val = s[22], s[23], int.from_bytes(s[24:28], "big")
            lev = val / (10 ** sc) if sc not in (0, 255) and val != 0xFFFFFFFF else (0 if val == 0xFFFFFFFF else val)
            step = fstep * {0: 1 / 60, 1: 1, 2: 24, 13: 1 / 3600}.get(unit, 1)
            if tmpl == 8 and len(s) >= 41 and ref is not None:   # acumulado o máximo: hasta el final del intervalo
                end = datetime(int.from_bytes(s[34:36], "big"), s[36], s[37], s[38], s[39], tzinfo=timezone.utc)
                step = (end - ref).total_seconds() / 3600
            tl = {1: "surface", 103: "heightAboveGround", 101: "meanSea"}.get(typ, str(typ))
            return key, int(round(step)), tl, int(round(lev))
        if L <= 0:
            break
        p += L
    raise ValueError("sin sección 4")


def full_table(url, size):
    """[(offset, longitud, clave, paso, tipo, nivel)] recorriendo las cabeceras (ficheros pequeños)."""
    if url in _TAB:
        return _TAB[url]
    out, off = [], 0
    while off < size:
        b = http().get(url, headers={"Range": f"bytes={off}-{off + HEAD - 1}"}, timeout=60).content
        ln = int.from_bytes(b[8:16], "big")
        out.append((off, ln, *parse_head(b)))
        off += ln
    _TAB[url] = out
    return out


def _boundary(url, size, guess, win=3_000_000):
    """Primer mensaje que empieza en [guess, guess + win): (offset, cabecera) comprobando que el siguiente
    también empieza donde dice su longitud."""
    guess = max(0, min(size - 1, int(guess)))
    buf = http().get(url, headers={"Range": f"bytes={guess}-{min(size, guess + win) - 1}"}, timeout=180).content
    i = buf.find(b"GRIB")
    while i >= 0:
        if i + 16 <= len(buf) and buf[i + 7] == 2:
            ln = int.from_bytes(buf[i + 8:i + 16], "big")
            nxt = guess + i + ln
            if 0 < ln < 60_000_000 and nxt <= size:
                ok = nxt == size
                if not ok:
                    if i + ln + 8 <= len(buf):
                        ok = buf[i + ln:i + ln + 4] == b"GRIB"
                    else:
                        ok = http().get(url, headers={"Range": f"bytes={nxt}-{nxt + 7}"}, timeout=60).content[:4] == b"GRIB"
                if ok:
                    head = buf[i:i + HEAD] if i + HEAD <= len(buf) else \
                        http().get(url, headers={"Range": f"bytes={guess + i}-{guess + i + HEAD - 1}"}, timeout=60).content
                    return guess + i, head
        i = buf.find(b"GRIB", i + 1)
    return None


def find_sorted(url, size, n_msgs, pos_of, target):
    """Offset y longitud del mensaje en la posición «target» de un fichero cuyos mensajes siguen un orden
    conocido (pos_of(cabecera) → posición). Búsqueda por interpolación + recorrido corto."""
    lo_off, lo_pos = 0, 0
    hi_off, hi_pos = size, n_msgs
    for _ in range(12):
        guess = lo_off + (hi_off - lo_off) * (target - lo_pos) / max(1, hi_pos - lo_pos)
        got = _boundary(url, size, guess - 400_000)
        if not got:
            break
        off, head = got
        pos = pos_of(parse_head(head))
        if pos == target:
            return off, int.from_bytes(head[8:16], "big")
        if pos < target:
            lo_off, lo_pos = off, pos
            if target - pos <= 6:   # cerca: se recorre
                o = off
                for _ in range(target - pos):
                    b = http().get(url, headers={"Range": f"bytes={o}-{o + 15}"}, timeout=60).content
                    o += int.from_bytes(b[8:16], "big")
                b = http().get(url, headers={"Range": f"bytes={o}-{o + HEAD - 1}"}, timeout=60).content
                if pos_of(parse_head(b)) == target:
                    return o, int.from_bytes(b[8:16], "big")
        else:
            hi_off, hi_pos = off, pos
    return None


HP1_VARS = [(0, 2, 0), (0, 2, 1), (0, 0, 0), (0, 1, 1), (0, 2, 2), (0, 2, 3), (0, 3, 0)]
HP1_LEVS = [10, 20, 35, 50, 75, 100, 150, 200, 250, 375, 500, 625, 750, 875, 1000, 1125, 1250, 1375, 1500,
            1750, 2000, 2250, 2500, 2750, 3000]


def fetch25(run, pk, step, wants):
    """{nombre: (campo, geo)} de un paquete de AROME 0,025° a la hora «step» desde la pasada.
    wants: {nombre: (clave GRIB, tipo de nivel o None, nivel o None)}."""
    files = _files25(run, pk)
    fk = next(((a, b) for (a, b) in files if a <= step <= b), None)
    if not fk:
        return {}
    url, size = files[fk]
    out = {}
    if pk == "HP1":   # enorme: orden fijo (variable, hora, nivel)
        a, b = fk
        nst = b - a + 1
        pos_of = lambda h: HP1_VARS.index(h[0]) * nst * len(HP1_LEVS) + (h[1] - a) * len(HP1_LEVS) + HP1_LEVS.index(h[3])
        for name, (key, tl, lev) in wants.items():
            target = HP1_VARS.index(key) * nst * len(HP1_LEVS) + (step - a) * len(HP1_LEVS) + HP1_LEVS.index(lev)
            got = find_sorted(url, size, len(HP1_VARS) * nst * len(HP1_LEVS), pos_of, target)
            if got:
                off, ln = got
                out[name] = _decode25(http().get(url, headers={"Range": f"bytes={off}-{off + ln - 1}"}, timeout=180).content)
        return out
    tab = full_table(url, size)
    for name, (key, tl, lev) in wants.items():
        for off, ln, k, st, typ, lv in tab:
            if k == key and st == step and (tl is None or typ == tl) and (lev is None or lv == lev):
                out[name] = _decode25(http().get(url, headers={"Range": f"bytes={off}-{off + ln - 1}"}, timeout=180).content)
                break
    return out


# horas locales de la noche que acaba el día D (las de la víspera, < 12, se refieren a D-1)
NIGHT_HL = (18, 20, 22, 24, 26, 28, 30)     # 18, 20, 22 de la víspera y 0, 2, 4, 6 de D


def night25(run, day):
    """Rasgos de la noche que acaba el día «day» con AROME 0,025° de la pasada «run» (cada 2 h):
    {nombre: campo (BOX25)}, geo. Los de la tarde (t18…, td20…) quedan nan si la pasada empieza después."""
    r0 = datetime.strptime(run, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    prev = day - timedelta(days=1)
    base = datetime(prev.year, prev.month, prev.day, tzinfo=TZ)
    steps = {}
    for hl in NIGHT_HL:
        st = round(((base + timedelta(hours=hl)) - r0).total_seconds() / 3600)
        if st >= 1:
            steps[hl] = st
    if len(steps) < 4:
        return None, None
    want_sp1 = {"t2": ((0, 0, 0), "heightAboveGround", 2), "u": ((0, 2, 2), "heightAboveGround", 10),
                "v": ((0, 2, 3), "heightAboveGround", 10)}
    want_sp2 = {"td": ((0, 0, 6), "heightAboveGround", 2), "cl": ((0, 6, 3), None, None),
                "cm": ((0, 6, 4), None, None), "ch": ((0, 6, 5), None, None), "blh": ((0, 3, 18), None, None)}
    H, geo = {}, None
    for hl, st in steps.items():
        got = {}
        got.update(fetch25(run, "SP1", st, want_sp1))
        got.update(fetch25(run, "SP2", st, want_sp2))
        if hl in (22, 26, 30):
            got.update(fetch25(run, "HP1", st, {"t100": ((0, 0, 0), "heightAboveGround", 100)}))
        if hl in (20, 30) or (hl == min(steps) and hl != 20):
            got.update({"lw": v for v in fetch25(run, "SP3", st, {"lw": ((0, 5, 3), None, None)}).values()})
        if hl == 30:
            got.update(fetch25(run, "SP1", st, {"snow": ((0, 1, 66), None, None)}))
        for k, (arr, g) in got.items():
            H.setdefault(k, {})[hl] = arr
            geo = g
    if "t2" not in H or len(H["t2"]) < 4:
        return None, None
    K = lambda v: v - 273.15
    hrs = sorted(h for h in H["t2"] if h >= 20)
    ws = {h: np.hypot(H["u"][h], H["v"][h]) for h in hrs if h in H.get("u", {})}
    cld = {h: np.maximum(np.maximum(H["cl"][h], 0.8 * H["cm"][h]), 0.4 * H["ch"][h]) / 100
           for h in hrs if h in H.get("cl", {}) and h in H.get("cm", {}) and h in H.get("ch", {})}
    hh = [h for h in hrs if h in ws and h in cld]
    out = {}
    if hh:
        out["rad"] = np.mean([(1 - np.clip(cld[h], 0, 1)) * np.exp(-ws[h] / 3) for h in hh], 0)
        out["calm"] = np.mean([ws[h] < 1.5 for h in hh], 0)
        out["clear"] = np.mean([cld[h] < 0.3 for h in hh], 0)
        out["ws_mean"] = np.mean([ws[h] for h in hh], 0)
        out["ws_min"] = np.min([ws[h] for h in hh], 0)
        out["cloud_mean"] = np.mean([cld[h] for h in hh], 0)
        out["u"] = np.mean([H["u"][h] for h in hh], 0)
        out["v"] = np.mean([H["v"][h] for h in hh], 0)
    last = max(H["t2"])
    if last in H.get("cl", {}):
        out["cl_dawn"] = H["cl"][last] / 100
    if last in H.get("td", {}):
        out["tdd_dawn"] = K(H["t2"][last]) - K(H["td"][last])
        out["td_dawn"] = K(H["td"][last])
    for hl in (18, 20, 22):
        out[f"t{hl}"] = K(H["t2"][hl]) if hl in H["t2"] else np.full_like(H["t2"][last], np.nan)
        out[f"td{hl}"] = K(H["td"][hl]) if hl in H.get("td", {}) else np.full_like(H["t2"][last], np.nan)
    inv = [K(H["t100"][h]) - K(H["t2"][h]) for h in (22, 26, 30) if h in H.get("t100", {})]
    if inv:
        out["inv"] = np.mean(inv, 0)
        if 30 in H.get("t100", {}):
            out["inv_dawn"] = K(H["t100"][30]) - K(H["t2"][30])
    b = [H["blh"][h] for h in hh if h in H.get("blh", {})]
    if b:
        out["blh"] = np.mean(b, 0)
    lw = H.get("lw", {})
    if len(lw) >= 2:
        h0, h1 = min(lw), max(lw)
        out["lw"] = (lw[h1] - lw[h0]) / ((h1 - h0) * 3600)
    if "snow" in H:
        out["snow_new"] = H["snow"][30]
    return {k: np.asarray(v, np.float32) for k, v in out.items()}, geo


# ------------------------------------------------------------------ tarde en las estaciones
def evening_obs(series, day_eve, hours=(18, 20, 22)):
    """{id: [ta18, ta20, ta22, td18, td20, td22]} de la tarde de «day_eve» (hora local) desde series.json
    (24 h, cada 10 min; ta en décimas, hr en %). None en las horas que no cubre la serie."""
    if not series or "v" not in series:
        return {}
    t0, step, n = series["t0"], series["step"], series["n"]
    idx = {}
    for h in hours:
        t = int(datetime(day_eve.year, day_eve.month, day_eve.day, h, tzinfo=TZ).timestamp())
        k = round((t - t0) / step)
        if 0 <= k < n:
            idx[h] = k
    if not idx:
        return {}
    out = {}
    for sid, v in series["v"].items():
        ta, hr = v.get("ta") or [], v.get("hr") or []
        row = []
        for h in hours:
            k = idx.get(h)
            vals = [ta[j] for j in range(max(0, k - 1), min(len(ta), k + 2)) if ta[j] is not None] if k is not None else []
            row.append(round(float(np.median(vals)) / 10, 1) if vals else None)
        for i, h in enumerate(hours):
            k = idx.get(h)
            t = row[i]
            hv = [hr[j] for j in range(max(0, k - 1), min(len(hr), k + 2)) if j < len(hr) and hr[j] is not None] if k is not None else []
            row.append(round(dewpoint(t, float(np.median(hv))), 1) if t is not None and hv else None)
        if any(x is not None for x in row[:3]):
            out[sid] = row
    return out


def dewpoint(t, rh):
    rh = min(100.0, max(1.0, rh))
    a, b = 17.62, 243.12
    g = math.log(rh / 100) + a * t / (b + t)
    return b * g / (a - g)
