"""Paths and feed addresses shared by the pipeline scripts.

Kept free of heavy imports so the collectors can run with only requests and protobuf installed.
"""

from __future__ import annotations

import datetime as dt
from pathlib import Path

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
