"""Measure how reliable each bus route really is, from positions recorded by collector.py.

    python reliability.py              # use everything recorded so far
    python reliability.py --days 7     # only the last 7 days

For each direction of every route we pick three timing stops (about a quarter, half and three
quarters of the way along), work out when each recorded bus passed them, and compare the gaps
between consecutive buses with the gap the timetable promises for that hour.

Writes web/public/data/reliability.json, which the web app shows in its Reliability tab.
"""

from __future__ import annotations

import argparse
import collections
import datetime as dt
import itertools
import json
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path

from common import PathIndex, day_type, decode_polyline
from feeds import DATA_DIR, KL_TZ, WEB_DATA_DIR

SNAP_MAX_M = 80.0
MAX_REPORT_GAP_S = 180  # don't interpolate a passing time across a longer GPS silence
RUN_BREAK_S = 600  # a vehicle silent this long starts a new run
OUTAGE_S = 120  # recording gaps longer than this invalidate any bus gap spanning them
MIN_GAPS = 6

METHOD = (
    "Measured at three stops along each direction of every route. A gap is the time between two "
    "consecutive buses passing the same stop, counted only while the collector was recording and "
    "the timetable had service. Promised gaps come from the GTFS timetable for that hour. Extra "
    "wait is the average extra time a rider arriving at a random moment waits, compared with a bus "
    "that ran exactly to the timetable. Buses that stop sending GPS look like missing buses."
)


@dataclass
class Shape:
    idx: int
    id: str
    path: PathIndex
    stops: list[tuple[str, float]]
    hw: dict[str, list[float]]
    route_key: str = ""


@dataclass
class Route:
    key: str
    feed: str
    short: str
    long: str
    shapes: list[int] = field(default_factory=list)


def load_network(path: Path):
    data = json.loads(path.read_text())
    shapes = [
        Shape(i, s["id"], PathIndex(decode_polyline(s["path"])), [(data["stops"][si][0], d) for si, d in s["stops"]], s["hw"])
        for i, s in enumerate(data["shapes"])
    ]
    routes = {}
    for key, r in data["routes"].items():
        routes[key] = Route(key, key.split(":")[0], r["short"], r["long"], r["shapes"])
        for i in r["shapes"]:
            shapes[i].route_key = key
    return routes, shapes, data["trips"]


def find_route(routes: dict[str, Route], feed: str, route_id: str) -> Route | None:
    return routes.get(f"{feed}:{route_id}") or routes.get(f"{feed}:{route_id.split(' ')[0]}")


def choose_shape(route: Route, shapes: list[Shape], trips: dict, feed: str, trip_id: str, pts) -> Shape | None:
    if not route.shapes:
        return None
    if len(route.shapes) == 1:
        return shapes[route.shapes[0]]
    if f"{feed}:{trip_id}" in trips:
        return shapes[trips[f"{feed}:{trip_id}"]]
    sample = pts[:: max(1, len(pts) // 8)]
    return min((shapes[i] for i in route.shapes), key=lambda s: sum(s.path.project(lon, lat)[1] for _, lon, lat in sample))


def snap_run(path: PathIndex, pts: list[tuple[int, float, float]]) -> list[list[tuple[int, float]]]:
    """Project (ts, lon, lat) points onto the path. Returns one list of (ts, along) per trip
    instance; a big backwards jump (a loop route starting over) starts a new instance."""
    runs: list[list[tuple[int, float]]] = [[]]
    prev = None
    for ts, lon, lat in pts:
        hit = path.project(lon, lat, prev - 150, prev + 4000) if prev is not None else None
        if hit is None or hit[1] > SNAP_MAX_M:
            hit = path.project(lon, lat)
        if hit is None or hit[1] > SNAP_MAX_M:
            continue
        along = hit[0]
        if prev is not None and along < prev - 1000:
            runs.append([])
        runs[-1].append((ts, along))
        prev = along
    return [r for r in runs if len(r) >= 2]


def pass_time(snapped: list[tuple[int, float]], d: float) -> float | None:
    """First moment the vehicle crossed along-distance d, interpolated between GPS reports."""
    for (t0, a0), (t1, a1) in itertools.pairwise(snapped):
        if a0 < d <= a1 and 0 < t1 - t0 <= MAX_REPORT_GAP_S and a1 - a0 <= 3000:
            return t0 + (d - a0) / (a1 - a0) * (t1 - t0)
    return None


def timing_points(shape: Shape) -> list[float]:
    """Along-distances of up to three stops at roughly 25%, 50% and 75% of the route."""
    length = shape.path.length
    inner = [d for _, d in shape.stops if 0.15 * length <= d <= 0.85 * length]
    if not inner:
        return []
    picks = []
    for q in (0.25, 0.5, 0.75):
        d = min(inner, key=lambda x: abs(x - q * length))
        if not picks or abs(d - picks[-1]) > 200:
            picks.append(d)
    return picks


def outages(poll_times: list[float]) -> list[tuple[float, float]]:
    times = sorted(poll_times)
    return [(a, b) for a, b in itertools.pairwise(times) if b - a > OUTAGE_S]


def covered(gaps: list[tuple[float, float]], t0: float, t1: float) -> bool:
    return not any(a < t1 and b > t0 for a, b in gaps)


def scheduled_headway_s(shape: Shape, t: float) -> float:
    local = dt.datetime.fromtimestamp(t, KL_TZ)
    return shape.hw[day_type(local.date())][local.hour] * 60


def summarize(pairs: list[tuple[float, float]]) -> dict:
    """pairs = [(observed gap s, scheduled gap s)] -> headline numbers in minutes / percent."""
    g = [p[0] for p in pairs]
    s = [p[1] for p in pairs]
    n = len(pairs)
    awt = sum(x * x for x in g) / (2 * sum(g)) if sum(g) else 0.0
    swt = sum(x * x for x in s) / (2 * sum(s)) if sum(s) else 0.0
    return {
        "promisedMin": round(sum(s) / n / 60, 2),
        "actualMin": round(sum(g) / n / 60, 2),
        "ewtMin": round((awt - swt) / 60, 2),
        "bunchedPct": round(100 * sum(1 for x, y in pairs if x < 0.25 * y) / n, 1),
        "longGapPct": round(100 * sum(1 for x, y in pairs if x > 2 * y) / n, 1),
        "gaps": n,
    }


def compute(db: sqlite3.Connection, routes, shapes, trips, since: float | None):
    where, params = ("WHERE ts >= ?", [since]) if since else ("", [])
    poll_rows = db.execute(
        f"SELECT feed, fetched_at FROM polls WHERE ok = 1 {'AND fetched_at >= ?' if since else ''}", params
    ).fetchall()
    poll_times = collections.defaultdict(list)
    for feed, t in poll_rows:
        poll_times[feed].append(t)
    feed_outages = {f: outages(ts) for f, ts in poll_times.items()}

    rows = db.execute(
        f"SELECT feed, vehicle_id, ts, trip_id, route_id, lon, lat FROM positions {where} ORDER BY feed, vehicle_id, ts",
        params,
    ).fetchall()

    # (feed, vehicle) -> runs of consecutive reports on the same trip
    passes = collections.defaultdict(list)  # (shape idx, timing point) -> [(time, run id)]
    run_id = 0

    def flush(run):
        nonlocal run_id
        if len(run) < 2:
            return
        feed, _, _, trip_id, route_id, _, _ = run[0]
        route = find_route(routes, feed, route_id or "")
        if not route:
            return
        pts = [(r[2], r[5], r[6]) for r in run]
        shape = choose_shape(route, shapes, trips, feed, trip_id or "", pts)
        if not shape:
            return
        tps = timing_points(shape)
        for snapped in snap_run(shape.path, pts):
            run_id += 1
            for k, d in enumerate(tps):
                t = pass_time(snapped, d)
                if t is not None:
                    passes[(shape.idx, k)].append((t, run_id))

    run: list = []
    for r in rows:
        if run and (r[0] != run[-1][0] or r[1] != run[-1][1] or r[3] != run[-1][3] or r[2] - run[-1][2] > RUN_BREAK_S):
            flush(run)
            run = []
        run.append(r)
    flush(run)

    per_route = collections.defaultdict(lambda: {"pairs": [], "runs": set(), "tps": set()})
    for (shape_idx, k), plist in passes.items():
        shape = shapes[shape_idx]
        feed = shape.route_key.split(":")[0]
        plist.sort()
        for (t0, r0), (t1, r1) in itertools.pairwise(plist):
            # Two ids passing within seconds of each other is almost always one bus reported twice.
            if t1 - t0 < 10 or not covered(feed_outages.get(feed, []), t0, t1):
                continue
            s0, s1 = scheduled_headway_s(shape, t0), scheduled_headway_s(shape, t1)
            if not s0 or not s1:
                continue
            agg = per_route[shape.route_key]
            agg["pairs"].append((t1 - t0, (s0 + s1) / 2))
            agg["runs"].update((r0, r1))
            agg["tps"].add((shape_idx, k))

    out = []
    for key, agg in per_route.items():
        if not agg["pairs"]:
            continue
        route = routes[key]
        out.append(
            {
                "key": key,
                "feed": route.feed,
                "short": route.short,
                "long": route.long,
                **summarize(agg["pairs"]),
                "trips": len(agg["runs"]),
                "timingPoints": len(agg["tps"]),
            }
        )
    out.sort(key=lambda r: r["actualMin"] / r["promisedMin"] if r["promisedMin"] else 0, reverse=True)

    all_polls = sorted(t for ts in poll_times.values() for t in ts)
    kl_polls = sorted(poll_times.get("kl", all_polls))
    hours = sum(b - a for a, b in itertools.pairwise(kl_polls) if b - a <= OUTAGE_S) / 3600
    days = sorted({dt.datetime.fromtimestamp(t, KL_TZ).date().isoformat() for t in all_polls})
    window = {
        "from": dt.datetime.fromtimestamp(all_polls[0], KL_TZ).isoformat(timespec="seconds") if all_polls else None,
        "to": dt.datetime.fromtimestamp(all_polls[-1], KL_TZ).isoformat(timespec="seconds") if all_polls else None,
        "hours": round(hours, 2),
        "polls": len(all_polls),
        "days": days,
    }
    return out, window


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", type=Path, default=DATA_DIR / "positions.sqlite")
    ap.add_argument("--days", type=float, default=0, help="only use the most recent N days")
    ap.add_argument("--out", type=Path, default=WEB_DATA_DIR / "reliability.json")
    args = ap.parse_args()

    if not args.db.exists():
        raise SystemExit(f"{args.db} not found. Run collector.py first.")
    routes, shapes, trips = load_network(WEB_DATA_DIR / "bus.json")
    db = sqlite3.connect(args.db)
    since = dt.datetime.now().timestamp() - args.days * 86400 if args.days else None
    result, window = compute(db, routes, shapes, trips, since)
    if not window["polls"]:
        raise SystemExit("No polls recorded yet.")
    payload = {
        "generated": dt.datetime.now(KL_TZ).isoformat(timespec="seconds"),
        "window": window,
        "minGaps": MIN_GAPS,
        "method": METHOD,
        "routes": result,
    }
    args.out.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    enough = [r for r in result if r["gaps"] >= MIN_GAPS]
    print(
        f"{window['hours']:.1f} h recorded over {len(window['days'])} day(s); {len(result)} routes measured, {len(enough)} with >= {MIN_GAPS} gaps"
    )
    for r in enough[:10]:
        print(
            f"  {r['short']:>6}  promised {r['promisedMin']:5.1f} min  actual {r['actualMin']:5.1f} min  extra wait {r['ewtMin']:+5.1f} min  bunched {r['bunchedPct']:4.0f}%  ({r['gaps']} gaps)"
        )
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
