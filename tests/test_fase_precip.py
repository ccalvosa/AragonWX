"""Pruebas de scraper/aragonwx/fase_precip.py:  python -m unittest discover -s tests"""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scraper"))
from aragonwx import fase_precip as F  # noqa: E402

CFG = F.CONFIG


class Termodinamica(unittest.TestCase):
    def test_tw_saturado_es_ta(self):
        self.assertAlmostEqual(float(F.tw_psicro(0.0, 0.0, 900.0)), 0.0, places=3)

    def test_tw_conocido(self):   # tabla psicrométrica: 20 °C y 50 % a nivel del mar -> 13,7-13,8 °C
        self.assertAlmostEqual(float(F.tw_psicro(20.0, F.td_de_hr(20.0, 50.0), 1013.25)), 13.8, delta=0.15)

    def test_tw_cierra_la_ecuacion_y_queda_entre_td_y_ta(self):
        ta, hr, z = np.meshgrid(np.linspace(-20, 35, 12), np.linspace(5, 100, 12), [0, 1500, 3000])
        td, p = F.td_de_hr(ta, hr), F.presion(z)
        tw = F.tw_psicro(ta, td, p)
        np.testing.assert_allclose(F.es(tw) - CFG["psicrometro"] * p * (ta - tw), F.es(td), atol=2e-3)
        self.assertTrue(np.all((tw <= ta + 1e-6) & (tw >= td - 1e-3)))

    def test_hr_ida_y_vuelta(self):
        self.assertAlmostEqual(float(F.hr_de_td(3.0, F.td_de_hr(3.0, 71.0))), 71.0, places=6)

    def test_p_nieve(self):
        self.assertAlmostEqual(float(F.p_nieve(0, 100)), 0.8808, places=4)
        self.assertAlmostEqual(float(F.p_nieve(2, 83)), 0.5, places=6)   # 22 − 5,4 − 16,6 = 0


class Clasificacion(unittest.TestCase):
    def test_bordes_tw(self):
        n, ll = CFG["tw_nieve"], CFG["tw_lluvia"]
        self.assertEqual(F.fase_tw(np.array([n, n + 0.001, ll - 0.001, ll])).tolist(), [F.NIEVE, F.AGUANIEVE, F.AGUANIEVE, F.LLUVIA])

    def test_bordes_ks(self):
        def ta(p, hr=90.0):   # Ta que da esa probabilidad
            return (22 - 0.2 * hr - np.log(p / (1 - p))) / 2.7
        x = np.array([ta(0.581), ta(0.579), ta(0.401), ta(0.399)])
        self.assertEqual(F.fase_ks(x, 90.0).tolist(), [F.NIEVE, F.AGUANIEVE, F.AGUANIEVE, F.LLUVIA])

    def test_combinado(self):
        c = {**CFG, "esquema": "combinado"}
        ta, hr, tw = np.array([-3.0, 8.0, 3.0]), np.array([90.0, 90.0, 60.0]), np.array([-3.5, 7.3, 0.2])
        self.assertEqual(F.fase_ks(ta, hr)[2], F.NIEVE)
        self.assertEqual(F.clasifica(ta, hr, tw, c).tolist(), [F.NIEVE, F.LLUVIA, F.NIEVE])
        self.assertEqual(int(F.clasifica(ta[2], hr[2], np.float64(1.5), c)), F.AGUANIEVE)   # discrepan

    def test_esquema_desconocido(self):
        with self.assertRaises(ValueError):
            F.clasifica(0.0, 90.0, 0.0, {**CFG, "esquema": "x"})


class Campos(unittest.TestCase):
    def setUp(self):
        self.G = {"lat": 42.0 - np.arange(40) * 0.01, "lon": np.arange(40) * 0.01, "z": np.full((40, 40), 500.0)}

    def test_respeta_las_observaciones(self):
        rng = np.random.default_rng(1)
        i, j = rng.permutation(40)[:15], rng.permutation(40)[:15]
        v = rng.normal(2, 3, 15)
        self.G["z"][i, j] = z = rng.uniform(200, 2000, 15)
        n = F.Nucleo(self.G["lat"][i], self.G["lon"][j], self.G)
        c, near = n.campo(np.arange(15), z, v), n.distancia(np.arange(15))
        np.testing.assert_allclose(c[i, j], v, atol=0.15)
        self.assertLess(near[i, j].max(), 0.01)
        self.assertAlmostEqual(near[0, 0], min(F._km(42.0, 0.0, self.G["lat"][i], self.G["lon"][j])), places=2)

    def est(self, **k):
        return {"id": "a", "src": "AEMET", "name": "a", "lat": 42.0, "lon": 0.0, "alt": 500.0, "mala": False,
                "ta": [1.0, None, 3.0], "hr": [90, 90, 90], "t0": 0, "step": 600, "div": 1, **k}

    def test_ventana_y_control_de_calidad(self):
        self.assertEqual(F.observaciones([self.est()], 700)[0]["ta"], 3.0)       # la más cercana a t
        self.assertEqual(F.observaciones([self.est()], 1200 + 1801), [])           # fuera de ±30 min
        self.assertIsNone(F.observaciones([self.est(hr=[3, 90, 101])], 600)[0]["td"])
        self.assertIsNone(F.observaciones([self.est(src="CYNP")], 600)[0]["td"])   # solo Ta
        self.assertEqual(F.observaciones([self.est(src="WU")], 600), [])            # aficionado
        self.assertEqual(F.observaciones([self.est(ta=[99, 99, 99])], 600), [])


if __name__ == "__main__":
    unittest.main()
