"""
Partes meteorológicos de los refugios (alberguesyrefugios.com, FAM): https://www.alberguesyrefugios.com/datosmeteo

Cada refugio da un parte diario a mano: máxima, mínima, precipitación (cantidad y forma),
otros meteoros y espesor de nieve. El parte con fecha D cubre de las 10:00 de D-1 a las
10:00 de D, y la tabla se va llenando a lo largo del día según escribe cada refugio.

Como en la red manual de AEMET, el parte de D se apunta en el histórico al día D-1 (la
máxima es de la tarde de D-1; la lluvia, casi entera de D-1; la mínima, de la madrugada de D):
ctx["hist_patch_ref"] = {D-1: {id: {tx, tn, pr}}}. Así entra en el modo Histórico y en su
krigeado como cualquier estación. No hay dato «de hoy»: en directo solo se publica el parte
completo de los últimos 7 días (ctx["refugios"] -> out/refugios.json) para la ficha y la capa.

Identificador: «ref-» + el nombre de la pestaña del refugio en la página (collapse<slug>).
"""

import re
import unicodedata
from datetime import datetime, timedelta

from bs4 import BeautifulSoup

from ..common import log, num, parse_local, session

URL = "https://www.alberguesyrefugios.com/datosmeteo"
ROWS = {"temp. max": "tx", "temp. min": "tn", "precip. cantidad": "pr", "precip. forma": "forma",
        "otros meteoros": "met", "espesores": "nieve"}


def _txt(el):
    return " ".join(el.get_text(" ", strip=True).split())


def parse(text):
    """HTML -> {id: {"name": …, "partes": [{"d": "AAAA-MM-DD", tx, tn, pr, forma, met, nieve}, …]}}."""
    soup = BeautifulSoup(text, "html.parser")
    out = {}
    for box in soup.select("div.collapse[id^=collapse]"):
        slug = unicodedata.normalize("NFD", box["id"][len("collapse"):].lower())
        sid = "ref-" + re.sub(r"[^a-z0-9]+", "", slug.encode("ascii", "ignore").decode())
        head = soup.find(attrs={"data-target": "#" + box["id"]})
        table = box.find("table")
        if not table:
            continue
        dates = [_txt(th) for th in table.select("thead th")][1:]
        partes = []
        for d in dates:
            try:
                partes.append({"d": datetime.strptime(d, "%d/%m/%Y").strftime("%Y-%m-%d")})
            except ValueError:
                partes.append(None)
        for tr in table.select("tbody tr"):
            cells = tr.find_all("td")
            if not cells:
                continue
            label = _txt(cells[0]).lower()
            key = next((v for k, v in ROWS.items() if label.startswith(k)), None)
            if not key:
                continue
            for p, td in zip(partes, cells[1:]):
                if p is None:
                    continue
                t = _txt(td)
                if key in ("forma", "met"):
                    if t and t not in ("-", "0", "no"):
                        p[key] = t
                else:
                    v = num(t)
                    if v is not None:
                        p[key] = v
        out[sid] = {"name": _txt(head) if head else sid, "partes": [p for p in partes if p]}
    return out


def fetch(stations, ctx):
    r = session(Accept="text/html").get(URL, timeout=20)
    r.raise_for_status()
    r.encoding = r.encoding or "utf-8"
    data = parse(r.text)
    if not data:
        log("  Refugios: la página no trae tablas (¿ha cambiado el formato?)")
        return {}
    known = {st["id"] for st in stations}
    new = sorted(set(data) - known)
    if new:
        log(f"  Refugios: sin fila en stations.csv: {', '.join(new)}")
    res, patch, pub = {}, {}, {}
    for st in stations:
        d = data.get(st["id"])
        if not d or not d["partes"]:
            res[st["id"]] = {"off": True}
            continue
        last = max(d["partes"], key=lambda p: p["d"])
        res[st["id"]] = {"t": parse_local(last["d"] + " 10:00", "%Y-%m-%d %H:%M")}   # hora del parte
        if last.get("nieve") is not None:   # espesor de nieve: medido a la hora del parte
            res[st["id"]]["snow"] = last["nieve"]
        pub[st["id"]] = sorted(d["partes"], key=lambda p: p["d"], reverse=True)
        for p in d["partes"]:
            day = (datetime.strptime(p["d"], "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")
            v = {k: p[k] for k in ("tx", "tn", "pr") if p.get(k) is not None}
            if v.get("tx") is not None and v.get("tn") is not None and v["tx"] < v["tn"]:
                v.pop("tx"), v.pop("tn")
            if v:
                patch.setdefault(day, {})[st["id"]] = v
    ctx["hist_patch_ref"] = patch
    ctx["refugios"] = pub
    log(f"  Refugios: {len(pub)}/{len(stations)} con parte")
    return res
