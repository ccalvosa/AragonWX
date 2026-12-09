"""Quita del histórico (history/AAAA-MM.json) la lluvia groseramente errónea con las reglas de
scraper/aragonwx/rainqc.py (sin radar: no se guarda) y los ceros de los pluviómetros muertos de los
últimos 60 días. Lo quitado se apunta en history/lluvia_qc.json ({día: {id: [valor, motivo]}}) para
poder deshacerlo:  python3 scripts/limpia_lluvia.py [now.json] [--deshacer]
Con --solo-fijas solo quita toda la lluvia de los pluviómetros de rainqc.RAIN_OFF (error sistemático)."""
import json
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scraper"))
from aragonwx import rainqc  # noqa: E402

H = ROOT / "history"
LOG = H / "lluvia_qc.json"
args = [a for a in sys.argv[1:] if not a.startswith("--")]
log = json.loads(LOG.read_text()) if LOG.exists() else {}


def months():
    return sorted(p for p in H.glob("[0-9][0-9][0-9][0-9]-[0-9][0-9].json"))


if "--deshacer" in sys.argv:
    for f in months():
        doc = json.loads(f.read_text()); n = 0
        for k, day in enumerate(doc["days"]):
            for sid, (v, _) in log.get(day, {}).items():
                row = doc["data"].setdefault(sid, {}).setdefault("p", [None] * len(doc["days"]))
                if row[k] is None:
                    row[k] = v; n += 1
        if n:
            f.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")))
            print(f.name, n, "repuestos")
    LOG.unlink(missing_ok=True)
    sys.exit()

if "--solo-fijas" in sys.argv:
    total = 0
    for f in months():
        doc = json.loads(f.read_text()); n = 0
        for sid, why in rainqc.RAIN_OFF.items():
            col = doc["data"].get(sid, {}).get("p") or []
            for k, v in enumerate(col):
                if v is not None:
                    log.setdefault(doc["days"][k], {})[sid] = [v, why]
                    col[k] = None; n += 1
        if n:
            f.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")))
            print(f.name, n, "quitados")
            total += n
    LOG.write_text(json.dumps(log, ensure_ascii=False, indent=0, sort_keys=True))
    print(total, "valores quitados de", len(rainqc.RAIN_OFF), "pluviómetros")
    sys.exit()

now = json.loads(Path(args[0] if args else ROOT / "out/now.json").read_text())
I = {c: i for i, c in enumerate(now["cols"])}
meta = {r[I["id"]]: (r[I["lat"]], r[I["lon"]]) for r in now["rows"] if r[I["lat"]] is not None}
today = date.today().isoformat()
dead = rainqc.dead_gauges(H, {k: v for k, v in meta.items() if not k.startswith("ref-")}, today)
judge = lambda sid: not sid.startswith("ref-")
total = 0
for f in months():
    doc = json.loads(f.read_text()); mon = int(doc["month"][5:]); n = 0
    for k, day in enumerate(doc["days"]):
        if day >= today:
            continue
        pts = [{"id": sid, "lat": meta[sid][0], "lon": meta[sid][1], "v": r["p"][k]}
               for sid, r in doc["data"].items() if sid in meta and r.get("p") and r["p"][k] is not None]
        rm = {sid: why for sid, (c, why) in rainqc.flags(pts, None, mon, skip=dead, judge=judge).items()}
        for sid, why in rainqc.RAIN_OFF.items():   # error sistemático: toda su lluvia
            r = doc["data"].get(sid, {}).get("p")
            if r and r[k] is not None:
                rm[sid] = why
        for sid, why in dead.items():   # muertos: sus ceros de los últimos 60 días
            r = doc["data"].get(sid, {}).get("p")
            if r and r[k] is not None and r[k] <= 0.2 and (date.fromisoformat(today) - date.fromisoformat(day)).days <= 60:
                rm[sid] = why
        for sid, why in rm.items():
            col = doc["data"][sid]["p"]
            log.setdefault(day, {})[sid] = [col[k], why]
            col[k] = None
            n += 1
    if n:
        f.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")))
        print(f.name, n, "quitados")
        total += n
LOG.write_text(json.dumps(log, ensure_ascii=False, indent=0, sort_keys=True))
print(total, "valores quitados;", len(dead), "pluviómetros muertos")
