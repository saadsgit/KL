"""Record every bus position from the live feeds into SQLite, for the reliability report.

    python collector.py                  # poll until stopped (Ctrl+C), every 30 s
    python collector.py --minutes 90     # stop after 90 minutes
    python collector.py --db data/other.sqlite

Run it on an always-on machine for a few days; reliability.py needs that history. Each feed
is polled once per 30 s cycle, which is how often data.gov.my refreshes it, and well inside
its rate limit. Every poll is logged (including failures) so the report can tell a real gap
between buses from a gap in our own recording. Expect roughly 60-90 MB of data per day.
"""

from __future__ import annotations

import argparse
import logging
import re
import signal
import sqlite3
import time
from collections.abc import Callable
from pathlib import Path

import requests
from google.protobuf.message import DecodeError
from google.transit import gtfs_realtime_pb2

from feeds import BUS_FEEDS, DATA_DIR, REALTIME_URL

SCHEMA = """
CREATE TABLE IF NOT EXISTS polls (
    feed TEXT NOT NULL,
    fetched_at REAL NOT NULL,
    header_ts INTEGER,
    vehicles INTEGER,
    ok INTEGER NOT NULL,
    error TEXT
);
CREATE INDEX IF NOT EXISTS polls_feed_time ON polls (feed, fetched_at);
CREATE TABLE IF NOT EXISTS positions (
    feed TEXT NOT NULL,
    vehicle_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    trip_id TEXT,
    route_id TEXT,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    bearing REAL,
    speed REAL,
    fetched_at REAL NOT NULL,
    PRIMARY KEY (feed, vehicle_id, ts)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS positions_route_time ON positions (feed, route_id, ts);
"""

CYCLE_S = 30
log = logging.getLogger("collector")


def open_db(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path)
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript(SCHEMA)
    return db


class RateLimited(Exception):
    def __init__(self, retry_after: float):
        super().__init__(f"rate limited, retry in {retry_after:.0f} s")
        self.retry_after = retry_after


def fetch(session: requests.Session, feed_key: str) -> gtfs_realtime_pb2.FeedMessage:
    url = REALTIME_URL.format(category=BUS_FEEDS[feed_key]["category"])
    resp = session.get(url, timeout=20)
    if resp.status_code == 429:
        m = re.search(r"(\d+)\s*second", resp.text)
        raise RateLimited(float(m.group(1)) + 1 if m else 15.0)
    resp.raise_for_status()
    msg = gtfs_realtime_pb2.FeedMessage()
    msg.ParseFromString(resp.content)
    return msg


def store(db: sqlite3.Connection, feed_key: str, msg, fetched_at: float) -> int:
    header = int(msg.header.timestamp or fetched_at)
    rows = []
    for e in msg.entity:
        if not e.HasField("vehicle"):
            continue
        v = e.vehicle
        vid = v.vehicle.id or v.vehicle.license_plate or e.id
        ts = int(v.timestamp)
        if not ts or abs(ts - header) > 900:  # some units report clocks years off
            ts = header
        rows.append(
            (
                feed_key,
                vid,
                ts,
                v.trip.trip_id,
                v.trip.route_id,
                v.position.latitude,
                v.position.longitude,
                v.position.bearing,
                v.position.speed,
                fetched_at,
            )
        )
    db.executemany("INSERT OR IGNORE INTO positions VALUES (?,?,?,?,?,?,?,?,?,?)", rows)
    db.execute("INSERT INTO polls VALUES (?,?,?,?,1,NULL)", (feed_key, fetched_at, header, len(rows)))
    db.commit()
    return len(rows)


def collect(db: sqlite3.Connection, stop_at: float, keep_going: Callable[[], bool] = lambda: True) -> None:
    """Poll both feeds every CYCLE_S seconds until stop_at (Unix time) or until keep_going() is false."""
    session = requests.Session()
    session.headers["User-Agent"] = "kl-transit-3d collector"
    while keep_going() and time.time() < stop_at:
        cycle_start = time.time()
        for i, feed_key in enumerate(BUS_FEEDS):
            if i:
                time.sleep(2)  # spread the two requests a little
            fetched_at = time.time()
            try:
                msg = fetch(session, feed_key)
                n = store(db, feed_key, msg, fetched_at)
                log.info(
                    "%-6s %3d vehicles, feed time %s",
                    feed_key,
                    n,
                    time.strftime("%H:%M:%S", time.localtime(msg.header.timestamp)),
                )
            except (requests.RequestException, DecodeError, RateLimited) as err:  # keep going through hiccups
                db.execute("INSERT INTO polls VALUES (?,?,NULL,NULL,0,?)", (feed_key, fetched_at, str(err)[:200]))
                db.commit()
                log.warning("%-6s failed: %s", feed_key, err)
                if isinstance(err, RateLimited):
                    time.sleep(err.retry_after)
        while keep_going() and time.time() - cycle_start < CYCLE_S and time.time() < stop_at:
            time.sleep(0.5)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", type=Path, default=DATA_DIR / "positions.sqlite")
    ap.add_argument("--minutes", type=float, default=0, help="stop after this many minutes (0 = run forever)")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")

    db = open_db(args.db)
    stop_at = time.time() + args.minutes * 60 if args.minutes else float("inf")
    running = True

    def handle_stop(*_):
        nonlocal running
        running = False

    signal.signal(signal.SIGINT, handle_stop)
    signal.signal(signal.SIGTERM, handle_stop)
    log.info("writing to %s", args.db)
    collect(db, stop_at, lambda: running)
    db.close()
    log.info("stopped")


if __name__ == "__main__":
    main()
