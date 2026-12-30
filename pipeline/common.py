"""Shared helpers for the KL Transit 3D data pipeline.

Everything here is plain Python + numpy so the pipeline stays easy to run on a laptop or a
small always-on box. Distances use a local equirectangular approximation, which is accurate to
well under 0.1% at Kuala Lumpur's latitude and is mirrored exactly by the web app (geo.ts).
"""

from __future__ import annotations

import csv
import datetime as dt
import io
import math
import re
import zipfile
from pathlib import Path

import numpy as np
import requests

ROOT = Path(__file__).resolve().parent
RAW_DIR = ROOT / "raw"
DATA_DIR = ROOT / "data"
WEB_DATA_DIR = ROOT.parent / "web" / "public" / "data"

STATIC_URL = "https://api.data.gov.my/gtfs-static/prasarana?category={category}"
# The trailing slash matters: without it the API answers with a 301 redirect.
REALTIME_URL = "https://api.data.gov.my/gtfs-realtime/vehicle-position/prasarana/?category={category}"

# Bus feeds. `speed_unit` differs between the two feeds (checked against observed values).
BUS_FEEDS = {
    "kl": {"category": "rapid-bus-kl", "name": "Rapid KL bus", "speed_unit": "m/s"},
    "feeder": {"category": "rapid-bus-mrtfeeder", "name": "MRT feeder bus", "speed_unit": "km/h"},
}
RAIL_CATEGORY = "rapid-rail-kl"

KL_TZ = dt.timezone(dt.timedelta(hours=8))  # Malaysia has no daylight saving time

M_PER_DEG_LAT = 110_574.0
M_PER_DEG_LON_EQ = 111_320.0
REF_LAT = 3.14  # Kuala Lumpur


# --------------------------------------------------------------------------------------------
# Downloading and reading GTFS
# --------------------------------------------------------------------------------------------


def download_static(category: str, refresh: bool = False) -> Path:
    """Download and unzip a GTFS static feed into raw/<category>/ and return that folder."""
    out_dir = RAW_DIR / category
    if out_dir.exists() and (out_dir / "trips.txt").exists() and not refresh:
        return out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    resp = requests.get(STATIC_URL.format(category=category), timeout=120)
    resp.raise_for_status()
    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        for member in zf.namelist():
            name = Path(member).name
            if member.startswith("__MACOSX") or not name.endswith(".txt"):
                continue
            (out_dir / name).write_bytes(zf.read(member))
    return out_dir


def read_csv(folder: Path, name: str) -> list[dict[str, str]]:
    path = folder / name
    if not path.exists():
        return []
    with path.open(encoding="utf-8-sig", newline="") as fh:
        return [{k.strip(): (v or "").strip() for k, v in row.items() if k} for row in csv.DictReader(fh)]


def parse_hms(value: str) -> int:
    """GTFS time ("6:00:00", "24:00:00", "25:10:00") -> seconds after midnight of the service day."""
    h, m, s = value.split(":")
    return int(h) * 3600 + int(m) * 60 + int(s)


# --------------------------------------------------------------------------------------------
# Service calendars
# --------------------------------------------------------------------------------------------

WEEKDAY_COLS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]


def active_services(calendar: list[dict], calendar_dates: list[dict], day: dt.date) -> set[str]:
    """Service ids running on `day`, honouring calendar.txt ranges and calendar_dates.txt exceptions."""
    ymd = day.strftime("%Y%m%d")
    col = WEEKDAY_COLS[day.weekday()]
    active = {
        row["service_id"]
        for row in calendar
        if row.get(col) == "1" and row.get("start_date", "0") <= ymd <= row.get("end_date", "99999999")
    }
    for row in calendar_dates:
        if row.get("date") != ymd:
            continue
        if row.get("exception_type") == "1":
            active.add(row["service_id"])
        elif row.get("exception_type") == "2":
            active.discard(row["service_id"])
    return active


def representative_dates(start: dt.date) -> dict[str, dt.date]:
    """Next Monday, Saturday and Sunday on or after `start` (used to describe a 'typical' day)."""
    out = {}
    for key, weekday in (("wd", 0), ("sat", 5), ("sun", 6)):
        delta = (weekday - start.weekday()) % 7
        out[key] = start + dt.timedelta(days=delta)
    return out


def day_type(day: dt.date) -> str:
    return "sat" if day.weekday() == 5 else "sun" if day.weekday() == 6 else "wd"


# --------------------------------------------------------------------------------------------
# Geometry
# --------------------------------------------------------------------------------------------


def segment_lengths(lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    """Metres between consecutive points. Mirrors segLen() in web/src/geo.ts."""
    mid = np.radians((lat[1:] + lat[:-1]) / 2)
    dx = (lon[1:] - lon[:-1]) * M_PER_DEG_LON_EQ * np.cos(mid)
    dy = (lat[1:] - lat[:-1]) * M_PER_DEG_LAT
    return np.hypot(dx, dy)


def cumulative(lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    return np.concatenate([[0.0], np.cumsum(segment_lengths(lon, lat))])


def to_local_xy(lon, lat):
    k = M_PER_DEG_LON_EQ * math.cos(math.radians(REF_LAT))
    return np.asarray(lon) * k, np.asarray(lat) * M_PER_DEG_LAT


def simplify(coords: list[tuple[float, float]], tolerance_m: float) -> list[tuple[float, float]]:
    """Ramer-Douglas-Peucker on (lon, lat) pairs with a tolerance in metres."""
    if len(coords) < 3:
        return coords
    x, y = to_local_xy([c[0] for c in coords], [c[1] for c in coords])
    keep = np.zeros(len(coords), dtype=bool)
    keep[0] = keep[-1] = True
    stack = [(0, len(coords) - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        ax, ay, bx, by = x[a], y[a], x[b], y[b]
        px, py = x[a + 1 : b], y[a + 1 : b]
        vx, vy = bx - ax, by - ay
        seg2 = vx * vx + vy * vy
        if seg2 == 0:
            d = np.hypot(px - ax, py - ay)
        else:
            t = np.clip(((px - ax) * vx + (py - ay) * vy) / seg2, 0, 1)
            d = np.hypot(px - (ax + t * vx), py - (ay + t * vy))
        i = int(np.argmax(d))
        if d[i] > tolerance_m:
            k = a + 1 + i
            keep[k] = True
            stack.append((a, k))
            stack.append((k, b))
    return [c for c, k in zip(coords, keep) if k]


def dedupe_consecutive(coords: list[tuple[float, float]]) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for c in coords:
        if not out or abs(out[-1][0] - c[0]) > 1e-7 or abs(out[-1][1] - c[1]) > 1e-7:
            out.append(c)
    return out


def encode_polyline(coords: list[tuple[float, float]], precision: int = 5) -> str:
    """Google encoded polyline. Input is (lon, lat); the format stores lat first."""
    factor = 10**precision
    out = []
    prev_lat = prev_lon = 0
    for lon, lat in coords:
        ilat, ilon = round(lat * factor), round(lon * factor)
        for delta in (ilat - prev_lat, ilon - prev_lon):
            v = ~(delta << 1) if delta < 0 else delta << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        prev_lat, prev_lon = ilat, ilon
    return "".join(out)


def decode_polyline(text: str, precision: int = 5) -> list[tuple[float, float]]:
    factor = 10**precision
    coords, index, lat, lon = [], 0, 0, 0
    while index < len(text):
        vals = []
        for _ in range(2):
            shift = result = 0
            while True:
                b = ord(text[index]) - 63
                index += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            vals.append(~(result >> 1) if result & 1 else result >> 1)
        lat += vals[0]
        lon += vals[1]
        coords.append((lon / factor, lat / factor))
    return coords


class PathIndex:
    """A polyline with cumulative distances and fast point projection."""

    def __init__(self, coords: list[tuple[float, float]]):
        self.coords = coords
        self.lon = np.array([c[0] for c in coords], dtype=float)
        self.lat = np.array([c[1] for c in coords], dtype=float)
        self.cum = cumulative(self.lon, self.lat)
        self.length = float(self.cum[-1])
        self.x, self.y = to_local_xy(self.lon, self.lat)

    def distances_to_segments(self, lon: float, lat: float):
        """Distance (m) from a point to every segment, plus the along-path distance of each foot."""
        px, py = to_local_xy(lon, lat)
        ax, ay, bx, by = self.x[:-1], self.y[:-1], self.x[1:], self.y[1:]
        vx, vy = bx - ax, by - ay
        seg2 = vx * vx + vy * vy
        with np.errstate(invalid="ignore", divide="ignore"):
            t = np.where(seg2 > 0, ((px - ax) * vx + (py - ay) * vy) / seg2, 0.0)
        t = np.clip(t, 0, 1)
        d = np.hypot(px - (ax + t * vx), py - (ay + t * vy))
        along = self.cum[:-1] + t * (self.cum[1:] - self.cum[:-1])
        return d, along

    def project(self, lon: float, lat: float, lo: float | None = None, hi: float | None = None):
        """Nearest point on the path, optionally restricted to an along-distance window."""
        d, along = self.distances_to_segments(lon, lat)
        if lo is not None or hi is not None:
            mask = np.ones_like(d, dtype=bool)
            if lo is not None:
                mask &= self.cum[1:] >= lo
            if hi is not None:
                mask &= self.cum[:-1] <= hi
            if not mask.any():
                return None
            d = np.where(mask, d, np.inf)
        i = int(np.argmin(d))
        return float(along[i]), float(d[i])

    def candidates(self, lon: float, lat: float, max_dist: float) -> list[tuple[float, float]]:
        """Local minima of distance along the path (one per pass of the path near the point)."""
        d, along = self.distances_to_segments(lon, lat)
        near = d <= max_dist
        out: list[tuple[float, float]] = []
        i, n = 0, len(d)
        while i < n:
            if not near[i]:
                i += 1
                continue
            j = i
            while j + 1 < n and near[j + 1]:
                j += 1
            k = i + int(np.argmin(d[i : j + 1]))
            out.append((float(along[k]), float(d[k])))
            i = j + 1
        if not out:
            k = int(np.argmin(d))
            out.append((float(along[k]), float(d[k])))
        return out


def match_stops(path: PathIndex, stops: list[tuple[float, float]], max_dist: float = 120.0) -> list[float]:
    """Along-path distance for each stop, forcing them to be in order.

    Loop routes pass near the same stop more than once, so a nearest-point search is not enough.
    We collect every pass of the path near each stop and pick the ordered combination with the
    smallest total offset (a small dynamic programme over candidates).
    """
    cands = [path.candidates(lon, lat, max_dist) for lon, lat in stops]
    inf = float("inf")
    cost = [[inf] * len(c) for c in cands]
    back = [[-1] * len(c) for c in cands]
    for j, (_, dist) in enumerate(cands[0]):
        cost[0][j] = dist
    for i in range(1, len(cands)):
        for j, (along_j, dist_j) in enumerate(cands[i]):
            best, arg = inf, -1
            for k, (along_k, _) in enumerate(cands[i - 1]):
                if along_k <= along_j + 1.0 and cost[i - 1][k] < best:
                    best, arg = cost[i - 1][k], k
            if arg >= 0:
                cost[i][j] = best + dist_j
                back[i][j] = arg
    # If no ordered assignment exists (bad data), fall back to clamped greedy order.
    last = min(range(len(cands[-1])), key=lambda j: cost[-1][j])
    if cost[-1][last] == inf:
        out, floor = [], 0.0
        for c in cands:
            a = min(c, key=lambda t: t[1])[0]
            floor = max(floor, a)
            out.append(floor)
        return out
    picks = [0] * len(cands)
    picks[-1] = last
    for i in range(len(cands) - 1, 0, -1):
        picks[i - 1] = back[i][picks[i]]
    return [cands[i][picks[i]][0] for i in range(len(cands))]


# --------------------------------------------------------------------------------------------
# Names
# --------------------------------------------------------------------------------------------

_KEEP_UPPER = {
    "KL",
    "KLCC",
    "LRT",
    "MRT",
    "BRT",
    "KTM",
    "KLIA",
    "KLIA2",
    "USJ",
    "SS",
    "PJ",
    "SA",
    "UKM",
    "UPM",
    "UM",
    "IOI",
    "TTDI",
    "PPR",
    "PPUM",
    "HKL",
    "UiTM",
    "UITM",
    "TBS",
    "LDP",
    "KPJ",
    "MRR2",
    "AEON",
    "TRX",
    "PKNS",
    "SJKC",
    "SK",
    "SMK",
    "JPJ",
    "UIA",
    "IKEA",
    "MSU",
    "UCSI",
    "SEGI",
    "PDRM",
    "II",
    "III",
    "IV",
    "PPUKM",
    "ABCDE",
    "PPAM",
    "KWSP",
    "LHDN",
    "MBPJ",
    "DBKL",
    "MPSJ",
    "MBSA",
    "TNB",
    "LIMKOKWING",
    "BBCC",
    "NSK",
    "UOB",
    "CIMB",
    "RHB",
    "HSBC",
    "OCBC",
    "AIA",
    "IJN",
    "LRT3",
    "MRT2",
    "UTC",
    "MPAJ",
    "MPK",
    "MPS",
    "UNITEN",
    "UNISEL",
    "UTM",
    "IIUM",
    "INTI",
}


def nice_name(raw: str) -> str:
    """'STESEN LRT KL SENTRAL - REDONE' -> 'Stesen LRT KL Sentral - Redone'."""
    raw = re.sub(r"\s+", " ", raw.strip())
    if not raw or raw != raw.upper():
        return raw

    def cap(part: str) -> str:
        core = re.sub(r"[^A-Za-z0-9]", "", part)
        if core.upper() in _KEEP_UPPER or (any(ch.isdigit() for ch in core) and len(core) <= 6):
            return part.upper()
        lower = part.lower()
        m = re.search(r"[a-z]", lower)
        if not m:
            return part
        i = m.start()
        return lower[:i] + lower[i].upper() + lower[i + 1 :]

    # Capitalise each piece between spaces, hyphens, slashes and brackets.
    return re.sub(r"[^\s\-/()]+", lambda m: cap(m.group(0)), raw)
