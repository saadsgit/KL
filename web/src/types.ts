// Shapes of the JSON files produced by pipeline/build_static.py and pipeline/reliability.py.

export type FeedKey = 'kl' | 'feeder';
export type DayType = 'wd' | 'sat' | 'sun';
export type RGB = [number, number, number];

export interface RailJson {
  generated: string;
  lines: RailLineJson[];
  stations: StationJson[];
}

export interface RailLineJson {
  id: string;
  code: string;
  name: string;
  desc: string;
  category: string;
  color: string;
  cars: number;
  carLength: number;
  /** Set when the line's vehicles are live in a bus feed (Sunway BRT), so it is not simulated. */
  liveRoute: string | null;
  patterns: RailPatternJson[];
}

export interface RailPatternJson {
  dir: number;
  headsign: string;
  /** Encoded polyline (precision 5). */
  path: string;
  /** [stop id, metres along path, arrival s, departure s] relative to the trip's first arrival. */
  stops: [string, number, number, number][];
  /** Service id -> frequency windows [start s, end s, headway s]. */
  service: Record<string, [number, number, number][]>;
}

export interface StationJson {
  id: string;
  name: string;
  lon: number;
  lat: number;
  lines: string[];
}

export interface BusShapeJson {
  id: string;
  path: string;
  length: number;
  /** [index into BusJson.stops, metres along path] */
  stops: [number, number][];
  headsign: string;
  /** Scheduled minutes between buses for each hour of the day (0 = no service). */
  hw: Record<DayType, number[]>;
}

export interface BusJson {
  generated: string;
  feeds: Record<FeedKey, { name: string; url: string; speedUnit: 'm/s' | 'km/h' }>;
  routes: Record<string, { short: string; long: string; shapes: number[] }>;
  shapes: BusShapeJson[];
  /** "feed:trip_id" -> shape index, only for routes with more than one shape. */
  trips: Record<string, number>;
  /** [name, lon, lat] */
  stops: [string, number, number][];
}

export interface ReliabilityRoute {
  key: string;
  feed: FeedKey;
  short: string;
  long: string;
  promisedMin: number;
  actualMin: number;
  ewtMin: number;
  bunchedPct: number;
  longGapPct: number;
  gaps: number;
  trips: number;
  timingPoints: number;
}

export interface ReliabilityJson {
  generated: string;
  window: { from: string; to: string; hours: number; polls: number; days: string[] };
  minGaps: number;
  method: string;
  routes: ReliabilityRoute[];
}
