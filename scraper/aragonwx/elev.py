"""
Altitud a partir de las coordenadas, con los mismos MDT que usa la web (assets/dem*.png:
Aragón a 0,0025°, península y Baleares a 0,01°, Canarias a 0,004°; AWS Terrain Tiles, EU-DEM/SRTM).
Para las estaciones que no traen altitud. Se lee bajo demanda y una sola vez por pasada.
"""

import json

from .common import ROOT, log

ZONES = ["dem", "dem_es", "dem_ic"]   # de más fina a más gruesa
_dems = None


def _load():
    global _dems
    if _dems is not None:
        return _dems
    _dems = []
    try:
        import numpy as np
        from PIL import Image
    except ImportError as e:
        log(f"  Altitud MDT: sin {e.name}, no se calcula")
        return _dems
    for z in ZONES:
        try:
            meta = json.loads((ROOT / "assets" / f"{z}.json").read_text())
            a = np.asarray(Image.open(ROOT / "assets" / f"{z}.png").convert("RGB"), dtype=np.int32)
            _dems.append((meta, a[..., 0] * 256 + a[..., 1] - meta["offset"]))
        except Exception as e:   # noqa: BLE001
            log(f"  Altitud MDT {z}: ERROR {type(e).__name__}: {e}")
    return _dems


def alt_at(lat, lon):
    """Altitud (m) del MDT en ese punto, o None fuera de las zonas."""
    if lat is None or lon is None:
        return None
    for meta, z in _load():
        s, w, n, e = meta["bbox"]
        r, c = int((n - lat) // meta["step"]), int((lon - w) // meta["step"])
        if 0 <= r < meta["rows"] and 0 <= c < meta["cols"]:
            return max(0, int(z[r, c]))
    return None
