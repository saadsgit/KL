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
  /** Code printed on station signs, e.g. "KJ" for Kelana Jaya Line stations KJ1-KJ37. */
  badge: string;
  /** Text colour that reads on the line colour. */
  ink: string;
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

// Station codes on signs. GTFS calls the Sunway BRT stations BRT1-BRT7; signs say SB1-SB7.
const BADGE_OVERRIDES: Record<string, string> = { BRT: 'SB' };

/** Black or white, whichever has more contrast on the given colour (WCAG relative luminance). */
export function inkFor([r, g, b]: RGB): string {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) ? '#0b0f17' : '#ffffff';
}

export function hexToRgb(hex: string): RGB {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

export function buildRail(json: RailJson): { lines: RailLine[]; stations: Map<string, StationJson> } {
  const stations = new Map(json.stations.map((s) => [s.id, s]));
  const lines = json.lines.map((l) => {
    const prefix = /^[A-Za-z]+/.exec(l.patterns[0]?.stops[0]?.[0] ?? '')?.[0]?.toUpperCase() ?? l.code;
    const color = hexToRgb(l.color);
    const line: RailLine = {
      id: l.id,
      code: l.code,
      badge: BADGE_OVERRIDES[prefix] ?? prefix,
      ink: inkFor(color),
      name: l.name,
      category: l.category,
      color,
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

export function locate(p: RailPattern, tau: number): Pick<Train, 'd' | 'speed' | 'stopIdx' | 'dwelling'> {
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

export interface UpcomingStop {
  stop: RailStop;
  /** Seconds until arrival; 0 while the train is at this station. */
  inSec: number;
}

/** The station the train last left (or is at) and the next few it will stop at. */
export function stopsAhead(train: Train, count: number): { prev: RailStop; ahead: UpcomingStop[]; progress: number } {
  const s = train.pattern.stops;
  const prev = s[train.stopIdx];
  const ahead: UpcomingStop[] = [];
  const first = train.dwelling ? train.stopIdx : train.stopIdx + 1;
  for (let i = first; i < s.length && ahead.length < count; i++) {
    ahead.push({ stop: s[i], inSec: Math.max(0, s[i].arr - train.tau) });
  }
  const next = s[Math.min(train.stopIdx + 1, s.length - 1)];
  const span = next.d - prev.d;
  const progress = train.dwelling || span <= 0 ? 0 : Math.min(1, Math.max(0, (train.d - prev.d) / span));
  return { prev, ahead, progress };
}

/** Minutes between trains on this line right now (the more frequent direction), or 0 if none run. */
export function headwayNow(line: RailLine, clock: KlClock): number {
  let best = 0;
  for (const p of line.patterns) {
    for (const back of [0, 1]) {
      const windows = p.service[railServiceKey((clock.weekday + 7 - back) % 7)] ?? [];
      const t = clock.secOfDay + back * 86400;
      for (const [start, end, headway] of windows) {
        if (t >= start && t < end && headway > 0 && (!best || headway / 60 < best)) best = headway / 60;
      }
    }
  }
  return best;
}

/** Arrival time at the terminus, seconds after midnight of the train's service day. */
export function terminusArrival(train: Train): number {
  return train.dep + train.pattern.total;
}

/** A station as riders know it: platforms of several lines with the same name are one station. */
export interface Station {
  key: string;
  name: string;
  lng: number;
  lat: number;
  /** GTFS stop ids of its platforms, e.g. KJ13, AG7 and SP7 for Masjid Jamek. */
  ids: string[];
  lines: RailLine[];
}

export function buildStations(lines: RailLine[], stations: Map<string, StationJson>): Station[] {
  const byId = new Map(lines.map((l) => [l.id, l]));
  const out: Station[] = [];
  for (const s of stations.values()) {
    // Platforms that share a name and sit within ~150 m of each other are one interchange.
    const same = out.find((x) => x.name === s.name && Math.abs(x.lng - s.lon) < 0.0015 && Math.abs(x.lat - s.lat) < 0.0015);
    const its = s.lines.map((id) => byId.get(id)).filter((l): l is RailLine => !!l);
    if (same) {
      same.ids.push(s.id);
      for (const l of its) if (!same.lines.includes(l)) same.lines.push(l);
    } else out.push({ key: s.id, name: s.name, lng: s.lon, lat: s.lat, ids: [s.id], lines: its });
  }
  for (const st of out) st.lines.sort((a, b) => lines.indexOf(a) - lines.indexOf(b));
  return out;
}

export interface Arrivals {
  line: RailLine;
  pattern: RailPattern;
  /** Seconds until each of the next trains arrives; 0 while one is at the platform. */
  inSec: number[];
}

/**
 * The next trains at a station in each direction, from the timetable. A train counts until it
 * leaves the platform. Trains that end their trip here are left out.
 */
export function arrivalsAt(station: Station, clock: KlClock, horizonSec = 3600, count = 3): Arrivals[] {
  const out: Arrivals[] = [];
  for (const line of station.lines) {
    if (line.liveRoute) continue;
    for (const p of line.patterns) {
      const idx = p.stops.findIndex((s) => station.ids.includes(s.id));
      if (idx < 0 || idx === p.stops.length - 1) continue;
      out.push({ line, pattern: p, inSec: upcomingAt(p, idx, clock, horizonSec, count) });
    }
  }
  return out;
}

/** Seconds until the next trains on a pattern reach its stop `idx`; 0 while one is at the platform. */
export function upcomingAt(p: RailPattern, idx: number, clock: KlClock, horizonSec = 3600, count = 3): number[] {
  const stop = p.stops[idx];
  const times: number[] = [];
  for (const back of [1, 0]) {
    const windows = p.service[railServiceKey((clock.weekday + 7 - back) % 7)] ?? [];
    const t = clock.secOfDay + back * 86400;
    for (const [start, end, headway] of windows) {
      if (headway <= 0) continue;
      const kMin = Math.max(0, Math.ceil((t - stop.dep - start) / headway));
      const kMax = Math.floor((t + horizonSec - stop.arr - start) / headway);
      for (let k = kMin; k <= kMax; k++) {
        const dep = start + k * headway;
        if (dep >= end) break;
        times.push(Math.max(0, dep + stop.arr - t));
      }
    }
  }
  times.sort((a, b) => a - b);
  return times.slice(0, count);
}

/** First and last departure of today's service on a line, as seconds after midnight. */
export function serviceHours(line: RailLine, clock: KlClock): [number, number] | null {
  let first = Infinity;
  let last = -Infinity;
  for (const p of line.patterns) {
    for (const [start, end, headway] of p.service[railServiceKey(clock.weekday)] ?? []) {
      first = Math.min(first, start);
      // The last train leaves at the last multiple of the headway before the window closes.
      last = Math.max(last, start + Math.floor((end - start - 1) / Math.max(1, headway)) * headway);
    }
  }
  return Number.isFinite(first) ? [first, last] : null;
}
