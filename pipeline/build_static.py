"""Turn the official GTFS static feeds into the compact JSON files the web app loads.

    python build_static.py            # use cached downloads in raw/ if present
    python build_static.py --refresh  # re-download from data.gov.my first

Writes web/public/data/rail.json and web/public/data/bus.json.
"""

from __future__ import annotations

import argparse
import collections
import datetime as dt
import json
import sys

from common import (
    BUS_FEEDS,
    KL_TZ,
    RAIL_CATEGORY,
    REALTIME_URL,
    WEB_DATA_DIR,
    PathIndex,
    active_services,
    dedupe_consecutive,
    download_static,
    encode_polyline,
    match_stops,
    nice_name,
    parse_hms,
    read_csv,
    representative_dates,
    simplify,
)

# Car layout used by the train simulation: (cars per train, metres per car).
RAIL_CARS = {
    "AG": (6, 14.0),
    "PH": (6, 14.0),
    "KJ": (4, 17.0),
    "KGL": (4, 22.0),
    "PYL": (4, 22.0),
    "MR": (4, 12.0),
    "SA": (3, 19.0),
    "BRT": (1, 12.0),
}
# Lines whose vehicles are live in a bus feed instead of being simulated.
RAIL_LIVE_IN_BUS_FEED = {"BRT": "kl:B1000"}


def load_shapes(folder) -> dict[str, list[tuple[float, float]]]:
    pts = collections.defaultdict(list)
    for row in read_csv(folder, "shapes.txt"):
        pts[row["shape_id"]].append((int(row["shape_pt_sequence"]), float(row["shape_pt_lon"]), float(row["shape_pt_lat"])))
    return {sid: dedupe_consecutive([(lon, lat) for _, lon, lat in sorted(v)]) for sid, v in pts.items()}


def stop_times_by_trip(folder) -> dict[str, list[dict]]:
    out = collections.defaultdict(list)
    for row in read_csv(folder, "stop_times.txt"):
        out[row["trip_id"]].append(row)
    for rows in out.values():
        rows.sort(key=lambda r: int(r["stop_sequence"]))
    return out


def warn(msg: str) -> None:
    print("  warning:", msg, file=sys.stderr)


# --------------------------------------------------------------------------------------------
# Rail
# --------------------------------------------------------------------------------------------


def build_rail(refresh: bool) -> dict:
    folder = download_static(RAIL_CATEGORY, refresh)
    routes = read_csv(folder, "routes.txt")
    trips = read_csv(folder, "trips.txt")
    stops = {s["stop_id"]: s for s in read_csv(folder, "stops.txt")}
    shapes = load_shapes(folder)
    st_by_trip = stop_times_by_trip(folder)
    freq_by_trip = collections.defaultdict(list)
    for f in read_csv(folder, "frequencies.txt"):
        freq_by_trip[f["trip_id"]].append([parse_hms(f["start_time"]), parse_hms(f["end_time"]), int(f["headway_secs"])])

    lines, station_lines = [], collections.defaultdict(set)
    for r in routes:
        if r.get("status", "valid") != "valid":
            continue
        rid = r["route_id"]
        rtrips = [t for t in trips if t["route_id"] == rid]
        patterns = []
        for direction in sorted({t["direction_id"] for t in rtrips}):
            dtrips = [t for t in rtrips if t["direction_id"] == direction]
            tmpl = next((t for t in dtrips if t["service_id"] == "MonFri"), dtrips[0])
            sts = st_by_trip[tmpl["trip_id"]]
            coords = shapes[tmpl["shape_id"]]
            path = PathIndex(simplify(coords, 2.0))
            pts = [(float(stops[s["stop_id"]]["stop_lon"]), float(stops[s["stop_id"]]["stop_lat"])) for s in sts]
            along = match_stops(path, pts, max_dist=300.0)
            t0 = parse_hms(sts[0]["arrival_time"])
            stop_rows = []
            for s, a, (lon, lat) in zip(sts, along, pts):
                off = path.project(lon, lat)[1]
                if off > 150:
                    warn(f"{rid} dir {direction}: stop {s['stop_id']} is {off:.0f} m from the shape")
                stop_rows.append(
                    [s["stop_id"], round(a, 1), parse_hms(s["arrival_time"]) - t0, parse_hms(s["departure_time"]) - t0]
                )
                station_lines[s["stop_id"]].add(rid)
            for t in dtrips:  # every service day should follow the same running times
                other = st_by_trip[t["trip_id"]]
                if [x["stop_id"] for x in other] != [x["stop_id"] for x in sts]:
                    warn(f"{t['trip_id']} visits different stops than {tmpl['trip_id']}")
            patterns.append(
                {
                    "dir": int(direction),
                    "headsign": tmpl.get("trip_headsign", ""),
                    "path": encode_polyline(path.coords),
                    "stops": stop_rows,
                    "service": {t["service_id"]: sorted(freq_by_trip.get(t["trip_id"], [])) for t in dtrips},
                }
            )
        cars, car_len = RAIL_CARS.get(rid, (4, 18.0))
        lines.append(
            {
                "id": rid,
                "code": r["route_short_name"],
                "name": r["route_long_name"],
                "desc": r.get("route_desc", ""),
                "category": r.get("category", ""),
                "color": "#" + r["route_color"].upper(),
                "cars": cars,
                "carLength": car_len,
                "liveRoute": RAIL_LIVE_IN_BUS_FEED.get(rid),
                "patterns": patterns,
            }
        )

    stations = []
    for sid, s in stops.items():
        if sid not in station_lines:
            continue
        stations.append(
            {
                "id": sid,
                "name": nice_name(s["stop_name"]),
                "lon": round(float(s["stop_lon"]), 6),
                "lat": round(float(s["stop_lat"]), 6),
                "lines": sorted(station_lines[sid]),
            }
        )
    return {"lines": lines, "stations": stations}


# --------------------------------------------------------------------------------------------
# Buses
# --------------------------------------------------------------------------------------------


def hourly_headways_from_frequencies(trip_rows, freq_by_trip, services) -> list[float]:
    """Scheduled minutes between buses for each hour (0 = no service), from frequencies.txt.

    Windows are expanded into departures (start, start + headway, ... < end) and counted per
    hour, because Rapid KL splits the day into many short windows with gaps between them.
    """
    counts = [0] * 24
    for trip in trip_rows:
        if trip["service_id"] not in services:
            continue
        for start, end, hw in freq_by_trip.get(trip["trip_id"], []):
            if hw <= 0:
                continue
            for t in range(start, end, hw):
                counts[(t // 3600) % 24] += 1
    return [round(60 / c, 1) if c else 0 for c in counts]


def hourly_headways_from_trips(trip_rows, first_dep, services) -> list[float]:
    """Scheduled minutes between buses for each hour, from explicit trips (60 / trips that hour)."""
    counts = [0] * 24
    for trip in trip_rows:
        if trip["service_id"] in services and trip["trip_id"] in first_dep:
            counts[(first_dep[trip["trip_id"]] // 3600) % 24] += 1
    return [round(60 / c, 1) if c else 0 for c in counts]


def build_bus(feed_key: str, refresh: bool, today: dt.date, stops_out: list, stop_index: dict) -> dict:
    meta = BUS_FEEDS[feed_key]
    folder = download_static(meta["category"], refresh)
    routes = read_csv(folder, "routes.txt")
    trips = read_csv(folder, "trips.txt")
    stops = {s["stop_id"]: s for s in read_csv(folder, "stops.txt")}
    shapes = load_shapes(folder)
    st_by_trip = stop_times_by_trip(folder)
    calendar = read_csv(folder, "calendar.txt")
    calendar_dates = read_csv(folder, "calendar_dates.txt")
    freq_by_trip = collections.defaultdict(list)
    for f in read_csv(folder, "frequencies.txt"):
        freq_by_trip[f["trip_id"]].append((parse_hms(f["start_time"]), parse_hms(f["end_time"]), int(f["headway_secs"])))
    first_dep = {tid: parse_hms(rows[0]["departure_time"] or rows[0]["arrival_time"]) for tid, rows in st_by_trip.items() if rows}

    day_services = {}
    for key, day in representative_dates(today).items():
        svc = active_services(calendar, calendar_dates, day)
        if not svc:  # feed calendar has lapsed: fall back to the weekday flags alone
            col = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"][day.weekday()]
            svc = {c["service_id"] for c in calendar if c.get(col) == "1"}
        day_services[key] = svc

    trips_by_shape = collections.defaultdict(list)
    for t in trips:
        trips_by_shape[t["shape_id"]].append(t)

    shapes_out, shape_ids = [], {}
    for shape_id, strips in sorted(trips_by_shape.items()):
        if shape_id not in shapes:
            warn(f"{feed_key}: shape {shape_id} missing from shapes.txt")
            continue
        rep = max(strips, key=lambda t: len(st_by_trip.get(t["trip_id"], [])))
        sts = st_by_trip.get(rep["trip_id"], [])
        path = PathIndex(simplify(shapes[shape_id], 3.0))
        pts = [
            (float(stops[s["stop_id"]]["stop_lon"]), float(stops[s["stop_id"]]["stop_lat"])) for s in sts if s["stop_id"] in stops
        ]
        along = match_stops(path, pts) if pts else []
        stop_rows = []
        for s, a in zip([s for s in sts if s["stop_id"] in stops], along):
            gid = f"{feed_key}:{s['stop_id']}"
            if gid not in stop_index:
                st = stops[s["stop_id"]]
                stop_index[gid] = len(stops_out)
                stops_out.append([nice_name(st["stop_name"]), round(float(st["stop_lon"]), 6), round(float(st["stop_lat"]), 6)])
            stop_rows.append([stop_index[gid], round(a)])
        if freq_by_trip:
            hw = {k: hourly_headways_from_frequencies(strips, freq_by_trip, svc) for k, svc in day_services.items()}
        else:
            hw = {k: hourly_headways_from_trips(strips, first_dep, svc) for k, svc in day_services.items()}
        headsigns = collections.Counter(t.get("trip_headsign", "") for t in strips if t.get("trip_headsign"))
        shape_ids[shape_id] = len(shapes_out)
        shapes_out.append(
            {
                "id": f"{feed_key}:{shape_id}",
                "path": encode_polyline(path.coords),
                "length": round(path.length),
                "stops": stop_rows,
                "headsign": nice_name(headsigns.most_common(1)[0][0]) if headsigns else "",
                "hw": hw,
            }
        )

    routes_out, trips_out = {}, {}
    route_by_id = {r["route_id"]: r for r in routes}
    shapes_by_route = collections.defaultdict(list)
    for t in trips:
        if t["shape_id"] in shape_ids and shape_ids[t["shape_id"]] not in shapes_by_route[t["route_id"]]:
            shapes_by_route[t["route_id"]].append(shape_ids[t["shape_id"]])
    for rid, shape_list in shapes_by_route.items():
        r = route_by_id.get(rid)
        if not r:
            continue
        # The realtime feed identifies feeder routes by their long name (e.g. "T455").
        rt_key = rid if feed_key == "kl" else r["route_long_name"]
        if feed_key == "kl":
            short, desc = r["route_short_name"], nice_name(r["route_long_name"])
            if short.upper() == "SUNWAY LINE":  # the Sunway BRT; keep the route badge short
                short, desc = "BRT", f"Sunway Line · {desc}"
        else:
            short = r["route_long_name"]
            desc = shapes_out[shape_list[0]]["headsign"]
        routes_out[f"{feed_key}:{rt_key}"] = {"short": short, "long": desc, "shapes": shape_list}
        if len(shape_list) > 1:
            for t in trips:
                if t["route_id"] == rid and t["shape_id"] in shape_ids:
                    trips_out[f"{feed_key}:{t['trip_id']}"] = shape_ids[t["shape_id"]]

    return {
        "feed": {
            "name": meta["name"],
            "url": REALTIME_URL.format(category=meta["category"]),
            "speedUnit": meta["speed_unit"],
        },
        "routes": routes_out,
        "shapes": shapes_out,
        "trips": trips_out,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--refresh", action="store_true", help="re-download GTFS static feeds")
    args = ap.parse_args()

    now = dt.datetime.now(KL_TZ)
    WEB_DATA_DIR.mkdir(parents=True, exist_ok=True)

    print("rail ...")
    rail = build_rail(args.refresh)
    rail["generated"] = now.isoformat(timespec="seconds")
    (WEB_DATA_DIR / "rail.json").write_text(json.dumps(rail, separators=(",", ":"), ensure_ascii=False))
    print(f"  {len(rail['lines'])} lines, {len(rail['stations'])} stations")

    stops_out: list = []
    stop_index: dict = {}
    bus = {"generated": now.isoformat(timespec="seconds"), "feeds": {}, "routes": {}, "shapes": [], "trips": {}}
    for feed_key in BUS_FEEDS:
        print(f"{feed_key} ...")
        part = build_bus(feed_key, args.refresh, now.date(), stops_out, stop_index)
        offset = len(bus["shapes"])
        bus["feeds"][feed_key] = part["feed"]
        bus["shapes"].extend(part["shapes"])
        for key, r in part["routes"].items():
            r["shapes"] = [i + offset for i in r["shapes"]]
            bus["routes"][key] = r
        bus["trips"].update({k: v + offset for k, v in part["trips"].items()})
        print(f"  {len(part['routes'])} routes, {len(part['shapes'])} shapes")
    bus["stops"] = stops_out
    (WEB_DATA_DIR / "bus.json").write_text(json.dumps(bus, separators=(",", ":"), ensure_ascii=False))
    print(f"  {len(stops_out)} stops")
    for name in ("rail.json", "bus.json"):
        print(f"wrote {WEB_DATA_DIR / name} ({(WEB_DATA_DIR / name).stat().st_size / 1024:.0f} KB)")


if __name__ == "__main__":
    main()
