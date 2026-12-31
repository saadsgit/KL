import datetime as dt
import sqlite3
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from collector import SCHEMA
from common import M_PER_DEG_LAT, PathIndex, decode_polyline, encode_polyline, match_stops, nice_name
from feeds import KL_TZ
from reliability import Route, Shape, compute, pass_time, summarize

LAT = 3.14
LON = 101.70
M_LON = 111_320 * 0.998498  # metres per degree of longitude at 3.14 N


def east(m: float, north: float = 0.0) -> tuple[float, float]:
    return (LON + m / M_LON, LAT + north / M_PER_DEG_LAT)


def test_polyline_roundtrip():
    coords = [(101.69581, 3.14662), (101.70001, 3.15), (101.6, 3.0)]
    out = decode_polyline(encode_polyline(coords))
    assert all(abs(a[0] - b[0]) < 1e-5 and abs(a[1] - b[1]) < 1e-5 for a, b in zip(coords, out))


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("KL41 LRT SULTAN ISMAIL/WISMA SIME DARBY", "KL41 LRT Sultan Ismail/Wisma Sime Darby"),
        ("KOMPLEKS MUHIBBAH (BARAT)", "Kompleks Muhibbah (Barat)"),
        ("DATO' MENTERI - SA SENTRAL", "Dato' Menteri - SA Sentral"),
        ("Already Mixed Case", "Already Mixed Case"),
    ],
)
def test_nice_name(raw, expected):
    assert nice_name(raw) == expected


def test_match_stops_keeps_loop_order():
    # Out 1 km east, then back west 20 m further north: stops on the way back sit next to
    # stops on the way out, and must still be matched to the second pass.
    path = PathIndex([east(0), east(1000), east(1000, 20), east(0, 20)])
    stops = [east(300, -5), east(800, -5), east(800, 25), east(300, 25)]
    along = match_stops(path, stops)
    assert along == sorted(along)
    assert along[2] == pytest.approx(1020 + 200, abs=5)
    assert along[3] == pytest.approx(1020 + 700, abs=5)


def test_pass_time_interpolates_between_reports():
    assert pass_time([(0, 0.0), (30, 300.0), (60, 600.0)], 450) == pytest.approx(45)
    assert pass_time([(0, 0.0), (400, 600.0)], 300) is None  # GPS silent too long


def test_summarize_regular_and_bunched():
    regular = summarize([(600, 600)] * 4)
    assert regular["actualMin"] == 10 and regular["ewtMin"] == 0 and regular["bunchedPct"] == 0
    bunched = summarize([(60, 600), (1140, 600)])
    assert bunched["actualMin"] == 10
    assert bunched["bunchedPct"] == 50
    assert bunched["longGapPct"] == 0
    assert bunched["ewtMin"] == pytest.approx((543 - 300) / 60, abs=0.01)


def _simulate(departures_min: list[float]):
    """Buses along a straight 6 km route at 30 km/h, reporting every 30 s."""
    shape = Shape(
        0,
        "kl:TEST01",
        PathIndex([east(0), east(6000)]),
        [(f"S{i}", i * 500.0) for i in range(13)],
        {k: [10] * 24 for k in ("wd", "sat", "sun")},
        "kl:T1",
    )
    routes = {"kl:T1": Route("kl:T1", "kl", "T1", "Test route", [0])}
    start = dt.datetime(2026, 12, 30, 8, 0, tzinfo=KL_TZ).timestamp()
    db = sqlite3.connect(":memory:")
    db.executescript(SCHEMA)
    speed = 30 / 3.6
    for k, dep in enumerate(departures_min):
        t0 = start + dep * 60
        for step in range(0, int(6000 / speed) + 30, 30):
            lon, lat = east(min(6000, step * speed), north=3)
            db.execute(
                "INSERT INTO positions VALUES (?,?,?,?,?,?,?,?,?,?)",
                ("kl", f"BUS{k}", int(t0 + step), f"trip{k}", "T1", lat, lon, 90, speed, t0 + step),
            )
    last = start + (max(departures_min) + 20) * 60
    for t in range(int(start) - 60, int(last), 30):
        db.execute("INSERT INTO polls VALUES ('kl', ?, ?, 1, 1, NULL)", (t, t))
    return compute(db, routes, [shape], {}, None)


def test_compute_regular_service():
    routes, window = _simulate([0, 10, 20, 30, 40])
    (r,) = routes
    assert r["promisedMin"] == pytest.approx(10)
    assert r["actualMin"] == pytest.approx(10, abs=0.05)
    assert r["bunchedPct"] == 0
    assert r["timingPoints"] == 3
    assert window["hours"] > 0.5


def test_compute_detects_bunching():
    (r,), _ = _simulate([0, 10, 11, 30, 40])
    assert r["bunchedPct"] > 0
    assert r["longGapPct"] == 0
    assert r["ewtMin"] > 0
