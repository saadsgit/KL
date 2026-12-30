// Train simulation from the Rapid Rail GTFS timetable.
//
// Prasarana publishes no live train positions, only how often trains run (frequencies.txt)
// and the running time between stations (stop_times.txt). We place a train every headway
// along each line and move it between stations with a smooth accelerate/brake curve, which
// is roughly what you'd see from the platform when the line runs on schedule.

import { decodePolyline, Path } from './geo';
import { railServiceKey, type KlClock } from './time';
import type { RailJson, RGB, StationJson } from './types';

export interface RailStop {
  id: string;
  name: string;
  d: number;
  arr: number;
  dep: number;
}

export interface RailPattern {
  line: RailLine;
  dir: number;
  headsign: string;
  /** Terminus name parsed from the headsign ("From X to Y" -> "Y"). */
  to: string;
  path: Path;
  stops: RailStop[];
  service: Record<string, [number, number, number][]>;
  /** Seconds from first arrival to last arrival. */
  total: number;
}

export interface RailLine {
  id: string;
  code: string;
  name: string;
  category: string;
  color: RGB;
  hex: string;
  cars: number;
  carLength: number;
  liveRoute: string | null;
  patterns: RailPattern[];
}

export interface Train {
  id: string;
  line: RailLine;
  pattern: RailPattern;
  /** Service id of the timetable this train runs on ("MonFri", "Sat" or "Sun"). */
  service: string;
  /** Departure time from the first station, seconds after midnight of its service day. */
  dep: number;
  /** Seconds since departure. */
  tau: number;
  /** Metres along the pattern path (centre of the train). */
  d: number;
  /** m/s along the path. */
  speed: number;
  /** Index of the last station reached. */
  stopIdx: number;
  dwelling: boolean;
}

export function hexToRgb(hex: string): RGB {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

export function buildRail(json: RailJson): { lines: RailLine[]; stations: Map<string, StationJson> } {
  const stations = new Map(json.stations.map((s) => [s.id, s]));
  const lines = json.lines.map((l) => {
    const line: RailLine = {
      id: l.id,
      code: l.code,
      name: l.name,
      category: l.category,
      color: hexToRgb(l.color),
      hex: l.color,
      cars: l.cars,
      carLength: l.carLength,
      liveRoute: l.liveRoute,
      patterns: [],
    };
    line.patterns = l.patterns.map((p) => {
      const stops = p.stops.map(([id, d, arr, dep]) => ({ id, d, arr, dep, name: stations.get(id)?.name ?? id }));
      const m = /\bto\s+(.+)$/i.exec(p.headsign);
      return {
        line,
        dir: p.dir,
        headsign: p.headsign,
        to: m ? m[1] : stops[stops.length - 1].name,
        path: new Path(decodePolyline(p.path)),
        stops,
        service: p.service,
        total: stops[stops.length - 1].arr,
      };
    });
    return line;
  });
  return { lines, stations };
}

// Smoothstep: zero speed at both stations, peak speed 1.5x the average in between.
const ease = (x: number) => x * x * (3 - 2 * x);
const easeSlope = (x: number) => 6 * x * (1 - x);

function locate(p: RailPattern, tau: number): Pick<Train, 'd' | 'speed' | 'stopIdx' | 'dwelling'> {
  const s = p.stops;
  let lo = 0;
  let hi = s.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s[mid].arr <= tau) lo = mid;
    else hi = mid - 1;
  }
  const cur = s[lo];
  if (tau <= cur.dep || lo === s.length - 1) return { d: cur.d, speed: 0, stopIdx: lo, dwelling: true };
  const next = s[lo + 1];
  const span = Math.max(1, next.arr - cur.dep);
  const x = Math.min(1, Math.max(0, (tau - cur.dep) / span));
  const dist = next.d - cur.d;
  return { d: cur.d + dist * ease(x), speed: (dist * easeSlope(x)) / span, stopIdx: lo, dwelling: false };
}

/** Every train that should be on the network at `clock`, according to the timetable. */
export function activeTrains(lines: RailLine[], clock: KlClock): Train[] {
  const out: Train[] = [];
  for (const line of lines) {
    if (line.liveRoute) continue;
    for (const p of line.patterns) {
      // back = 1 picks up trains from yesterday's service that run past midnight.
      for (const back of [0, 1]) {
        const key = railServiceKey((clock.weekday + 7 - back) % 7);
        const windows = p.service[key];
        if (!windows) continue;
        const t = clock.secOfDay + back * 86400;
        for (const [start, end, headway] of windows) {
          if (t < start || t > end + p.total || headway <= 0) continue;
          const kMin = Math.max(0, Math.ceil((t - p.total - start) / headway));
          const kMax = Math.floor((t - start) / headway);
          for (let k = kMin; k <= kMax; k++) {
            const dep = start + k * headway;
            if (dep >= end) break;
            const tau = t - dep;
            if (tau < 0 || tau > p.total) continue;
            out.push({ id: `${line.id}.${p.dir}.${key}.${dep}`, line, pattern: p, service: key, dep, tau, ...locate(p, tau) });
          }
        }
      }
    }
  }
  return out;
}

/** Next station the train will stop at, with seconds until arrival (0 while dwelling there). */
export function nextStop(train: Train): { stop: RailStop; inSec: number } {
  const s = train.pattern.stops;
  if (train.dwelling) return { stop: s[train.stopIdx], inSec: 0 };
  const next = s[Math.min(train.stopIdx + 1, s.length - 1)];
  return { stop: next, inSec: Math.max(0, next.arr - train.tau) };
}
