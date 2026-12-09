"""
Serie de las últimas 24 h de todas las estaciones, cada 10 min (series.json), para las animaciones
exportadas del radar y del satélite (js/animexport.js): en cada imagen, el valor de cada estación a
esa hora. obs10.json solo tiene AEMET; esta, todas las de Aragón que transmiten.

Cada pasada coloca la lectura de cada estación en la casilla de 10 min de la hora de su dato (no
de la pasada), así coincide con la hora de la imagen. Valores enteros para que pese poco:
temperatura y lluvia en décimas, humedad en %, racha en km/h. La lluvia es la acumulada del día
(ya sin las ocultadas por el control de calidad); la web saca de ella la de 1 h y la acumulada.

  {"t0": inicio (epoch s, casilla 0), "step": 600, "n": 144,
   "v": {id: {"ta": [...], "hr": [...], "g": [...], "pr": [...]}}}
"""

STEP, N, MAX_AGE = 600, 144, 40 * 60
FIELDS = (("ta", "ta", 10), ("hr", "hr", 1), ("g", "gust", 1), ("pr", "pr", 10))


def update(prev, rows, cols, now):
    ix = {c: cols.index(c) for c in ("id", "ar", "st", "t", "ta", "hr", "gust", "pr")}
    end = int(now // STEP)            # casilla de ahora
    t0 = (end - N + 1) * STEP
    old = prev if prev and prev.get("step") == STEP and prev.get("n") == N else None
    shift = (t0 - old["t0"]) // STEP if old else N
    v = {}
    if old and shift < N:   # se desplaza la ventana: lo viejo sale por la izquierda
        for sid, ser in old.get("v", {}).items():
            nv = {k: (a[shift:] + [None] * shift) if shift > 0 else a for k, a in ser.items()}
            if any(x is not None for a in nv.values() for x in a):
                v[sid] = nv
    for r in rows:
        if not r[ix["ar"]] or r[ix["st"]] != "ok" or not r[ix["t"]] or now - r[ix["t"]] > MAX_AGE:
            continue
        k = int(r[ix["t"]] // STEP) - (end - N + 1)
        if not 0 <= k < N:
            continue
        ser = v.setdefault(r[ix["id"]], {})
        for key, col, mul in FIELDS:
            x = r[ix[col]]
            if x is None:
                continue
            a = ser.setdefault(key, [None] * N)
            a[k] = int(round(x * mul))
    for ser in v.values():   # sin listas vacías
        for key in [k for k, a in ser.items() if all(x is None for x in a)]:
            del ser[key]
    return {"t0": t0, "step": STEP, "n": N, "v": {k: s for k, s in v.items() if s}}
