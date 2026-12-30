"""Combine pieces recorded by scheduled_collect.py into one SQLite database for reliability.py.

    git clone --branch data --single-branch https://github.com/saadsgit/KL.git kl-data
    python load_chunks.py kl-data/chunks             # adds everything to data/positions.sqlite
    python reliability.py

Pieces from consecutive runs overlap by a few minutes; duplicates are dropped. Running it again
on the same folder only adds pieces it hasn't seen.
"""

from __future__ import annotations

import argparse
import csv
import gzip
from pathlib import Path

from collector import open_db
from feeds import DATA_DIR


def _num(value: str, kind=float):
    return kind(value) if value != "" else None


def load(src: Path, db_path: Path) -> tuple[int, int]:
    db = open_db(db_path)
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS polls_unique ON polls (feed, fetched_at)")
    before = db.execute("SELECT (SELECT count(*) FROM positions), (SELECT count(*) FROM polls)").fetchone()
    for path in sorted(src.rglob("*.positions.csv.gz")):
        with gzip.open(path, "rt", newline="") as fh:
            rows = csv.reader(fh)
            next(rows)
            db.executemany(
                "INSERT OR IGNORE INTO positions VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    (f, vid, int(ts), trip, route, float(lat), float(lon), _num(b), _num(s), float(at))
                    for f, vid, ts, trip, route, lat, lon, b, s, at in rows
                ),
            )
    for path in sorted(src.rglob("*.polls.csv.gz")):
        with gzip.open(path, "rt", newline="") as fh:
            rows = csv.reader(fh)
            next(rows)
            db.executemany(
                "INSERT OR IGNORE INTO polls VALUES (?,?,?,?,?,?)",
                ((f, float(at), _num(h, int), _num(v, int), int(ok), e or None) for f, at, h, v, ok, e in rows),
            )
    db.commit()
    after = db.execute("SELECT (SELECT count(*) FROM positions), (SELECT count(*) FROM polls)").fetchone()
    db.close()
    return after[0] - before[0], after[1] - before[1]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("src", type=Path, help="folder with the recorded pieces (the data branch's chunks/ folder)")
    ap.add_argument("--db", type=Path, default=DATA_DIR / "positions.sqlite")
    args = ap.parse_args()
    positions, polls = load(args.src, args.db)
    print(f"added {positions:,} bus reports and {polls:,} downloads to {args.db}")


if __name__ == "__main__":
    main()
