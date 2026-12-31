// Live buses from the data.gov.my GTFS-Realtime vehicle position feeds.
//
// Each bus reports roughly every 30 s. To animate smoothly we draw every bus DISPLAY_DELAY_S
// behind real time and interpolate between its two bracketing GPS reports, moving along the
// route shape when both reports snap onto it (so buses follow roads instead of cutting corners).

import { bearingDeg, decodePolyline, distanceM, Path, type LngLat } from './geo';
import { decodeFeed } from './gtfsrt';
import { dayType, klClock } from './time';
import type { BusJson, DayType, FeedKey } from './types';

export const DISPLAY_DELAY_S = 60;
const POLL_MS = 30_000;
const SNAP_MAX_M = 80;
const DROP_AFTER_MS = 180_000;
export const STALE_S = 180;
/** Two buses of the same route and direction closer than this count as bunched. */
export const BUNCH_M = 300;
/** Ignore buses this close to the first or last stop (they wait together at terminals). */
const TERMINAL_M = 300;

export interface BusStop {
  name: string;
  lng: number;
  lat: number;
  d: number;
}

export interface BusShape {
  idx: number;
  id: string;
  path: Path;
  stops: BusStop[];
  headsign: string;
  hw: Record<DayType, number[]>;
  route: BusRoute | null;
}

export interface BusRoute {
  key: string;
  feed: FeedKey;
  short: string;
  long: string;
  shapes: BusShape[];
}

interface Report {
  ts: number;
  lng: number;
  lat: number;
  bearing: number;
  speedMs: number;
  along: number | null;
}

export interface Bus {
  key: string;
  feed: FeedKey;
  vehicleId: string;
  plate: string;
  tripId: string;
  routeId: string;
  route: BusRoute | null;
  shape: BusShape | null;
  reports: Report[];
  lastListed: number;
  bunched: boolean;
}

export interface BusState {
  bus: Bus;
  pos: LngLat;
  heading: number;
  along: number | null;
  stale: boolean;
}

export interface Bunch {
  id: string;
  route: BusRoute;
  shape: BusShape;
  buses: Bus[];
  gapM: number;
  near: string;
  pos: LngLat;
  scheduledMin: number;
}

export interface FeedStatus {
  ok: boolean;
  lastOk: number;
  headerTs: number;
  count: number;
  error: string;
}

const angleDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

export class BusNetwork {
  readonly routes = new Map<string, BusRoute>();
  readonly shapes: BusShape[];
  readonly feeds: BusJson['feeds'];
  private readonly trips: Record<string, number>;

  constructor(json: BusJson) {
    this.feeds = json.feeds;
    this.trips = json.trips;
    this.shapes = json.shapes.map((s, idx) => ({
      idx,
      id: s.id,
      path: new Path(decodePolyline(s.path)),
      stops: s.stops.map(([si, d]) => {
        const [name, lng, lat] = json.stops[si];
        return { name, lng, lat, d };
      }),
      headsign: s.headsign,
      hw: s.hw,
      route: null,
    }));
    for (const [key, r] of Object.entries(json.routes)) {
      const route: BusRoute = {
        key,
        feed: key.split(':')[0] as FeedKey,
        short: r.short,
        long: r.long,
        shapes: r.shapes.map((i) => this.shapes[i]),
      };
      for (const s of route.shapes) s.route = route;
      this.routes.set(key, route);
    }
  }

  route(feed: FeedKey, routeId: string): BusRoute | null {
    // Some feeder buses report ids like "T155 Outbound" while the schedule calls the route "T155".
    return this.routes.get(`${feed}:${routeId}`) ?? this.routes.get(`${feed}:${routeId.split(' ')[0]}`) ?? null;
  }

  shapeFor(feed: FeedKey, route: BusRoute | null, tripId: string, lng: number, lat: number, bearing: number) {
    if (!route || route.shapes.length === 0) return null;
    if (route.shapes.length === 1) return route.shapes[0];
    const idx = this.trips[`${feed}:${tripId}`];
    if (idx !== undefined) return this.shapes[idx];
    let best: BusShape | null = null;
    let bestScore = Infinity;
    for (const s of route.shapes) {
      const pr = s.path.project(lng, lat);
      if (!pr) continue;
      const score = pr.dist + (angleDiff(s.path.bearingAt(pr.along), bearing) > 90 ? 250 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = s;
      }
    }
    return best;
  }
}

export class BusTracker {
  readonly buses = new Map<string, Bus>();
  readonly status: Record<FeedKey, FeedStatus> = {
    kl: { ok: false, lastOk: 0, headerTs: 0, count: 0, error: '' },
    feeder: { ok: false, lastOk: 0, headerTs: 0, count: 0, error: '' },
  };
  bunches: Bunch[] = [];
  onChange: () => void = () => {};
  private timers: Partial<Record<FeedKey, number>> = {};

  constructor(readonly net: BusNetwork) {}

  start(): void {
    this.schedule('kl', 0);
    this.schedule('feeder', 1500);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      for (const feed of ['kl', 'feeder'] as FeedKey[]) {
        if (Date.now() - this.status[feed].lastOk > POLL_MS) this.schedule(feed, 0);
      }
    });
  }

  private schedule(feed: FeedKey, delayMs: number): void {
    clearTimeout(this.timers[feed]);
    this.timers[feed] = window.setTimeout(() => void this.poll(feed), delayMs);
  }

  private async poll(feed: FeedKey): Promise<void> {
    let next = POLL_MS;
    const st = this.status[feed];
    if (document.visibilityState === 'hidden') {
      this.schedule(feed, POLL_MS);
      return;
    }
    try {
      const res = await fetch(this.net.feeds[feed].url, { cache: 'no-store' });
      if (res.status === 429) {
        const m = /(\d+)\s*second/.exec(await res.text());
        next = ((m ? Number(m[1]) : 10) + 1) * 1000;
        throw new Error('rate limited, retrying');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const msg = decodeFeed(await res.arrayBuffer());
      this.ingest(feed, msg.timestamp, msg.vehicles, Date.now());
      st.ok = true;
      st.lastOk = Date.now();
      st.headerTs = msg.timestamp;
      st.error = '';
    } catch (err) {
      st.ok = false;
      st.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.onChange();
      this.schedule(feed, next);
    }
  }

  ingest(feed: FeedKey, headerTs: number, vehicles: ReturnType<typeof decodeFeed>['vehicles'], nowMs: number): void {
    const header = headerTs || nowMs / 1000;
    const toMs = this.net.feeds[feed].speedUnit === 'km/h' ? 1 / 3.6 : 1;
    const seen = new Set<string>();
    for (const v of vehicles) {
      const id = v.vehicleId || v.plate || v.entityId;
      const key = `${feed}:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // A few units report clocks that are years off; fall back to the feed time for those.
      const ts = v.timestamp && Math.abs(v.timestamp - header) < 900 ? v.timestamp : header;
      let bus = this.buses.get(key);
      if (!bus) {
        bus = {
          key,
          feed,
          vehicleId: id,
          plate: '',
          tripId: '',
          routeId: '',
          route: null,
          shape: null,
          reports: [],
          lastListed: nowMs,
          bunched: false,
        };
        this.buses.set(key, bus);
      }
      bus.lastListed = nowMs;
      bus.plate = v.plate || v.label || id;
      if (bus.tripId !== v.tripId || bus.routeId !== v.routeId || !bus.route) {
        bus.tripId = v.tripId;
        bus.routeId = v.routeId;
        bus.route = this.net.route(feed, v.routeId);
        const shape = this.net.shapeFor(feed, bus.route, v.tripId, v.lng, v.lat, v.bearing);
        if (shape !== bus.shape) {
          bus.shape = shape;
          for (const r of bus.reports) r.along = null;
        }
      }
      const last = bus.reports[bus.reports.length - 1];
      if (last && ts <= last.ts) continue;
      let along: number | null = null;
      if (bus.shape) {
        const path = bus.shape.path;
        const prev = last?.along;
        let pr = prev != null ? path.project(v.lng, v.lat, prev - 150, prev + 4000) : null;
        if (!pr || pr.dist > SNAP_MAX_M) pr = path.project(v.lng, v.lat);
        if (pr && pr.dist <= SNAP_MAX_M) along = pr.along;
      }
      bus.reports.push({
        ts,
        lng: v.lng,
        lat: v.lat,
        bearing: Number.isFinite(v.bearing) ? v.bearing : 0,
        speedMs: Number.isFinite(v.speed) ? v.speed * toMs : 0,
        along,
      });
      if (bus.reports.length > 8) bus.reports.shift();
    }
    for (const [key, bus] of this.buses) {
      if (bus.feed === feed && nowMs - bus.lastListed > DROP_AFTER_MS) this.buses.delete(key);
    }
    this.status[feed].count = seen.size;
    this.computeBunches(nowMs);
  }

  /** Where to draw a bus at time tSec (Unix seconds). */
  stateAt(bus: Bus, tSec: number, nowSec: number): BusState {
    const r = bus.reports;
    const n = r.length;
    const latest = r[n - 1];
    const stale = nowSec - latest.ts > STALE_S;
    if (n === 1 || tSec <= r[0].ts) {
      const a = r[0];
      const heading = bus.shape && a.along != null ? bus.shape.path.bearingAt(a.along) : a.bearing;
      return { bus, pos: [a.lng, a.lat], heading, along: a.along, stale };
    }
    let i: number;
    let f: number;
    if (tSec >= latest.ts) {
      i = n - 2;
      f = 1;
    } else {
      i = n - 2;
      while (i > 0 && r[i].ts > tSec) i--;
      f = (tSec - r[i].ts) / Math.max(1, r[i + 1].ts - r[i].ts);
    }
    const a = r[i];
    const b = r[i + 1];
    const straight = distanceM([a.lng, a.lat], [b.lng, b.lat]);
    if (bus.shape && a.along != null && b.along != null) {
      const dAlong = b.along - a.along;
      if (dAlong >= -20 && dAlong <= straight * 2.5 + 150) {
        const d = a.along + Math.max(0, dAlong) * f;
        return { bus, pos: bus.shape.path.pointAt(d), heading: bus.shape.path.bearingAt(d), along: d, stale };
      }
    }
    const pos: LngLat = [a.lng + (b.lng - a.lng) * f, a.lat + (b.lat - a.lat) * f];
    const heading = straight > 5 ? bearingDeg([a.lng, a.lat], [b.lng, b.lat]) : b.bearing;
    return { bus, pos, heading, along: null, stale };
  }

  latest(bus: Bus) {
    return bus.reports[bus.reports.length - 1];
  }

  /** Next stop ahead of the bus on its route shape, using the latest report. */
  nextStop(bus: Bus): BusStop | null {
    const along = this.latest(bus).along;
    if (!bus.shape || along == null) return null;
    return bus.shape.stops.find((s) => s.d > along + 15) ?? null;
  }

  /** The stop the bus last passed and the next few ahead, measured from where it is drawn. */
  stopsAhead(
    bus: Bus,
    along: number | null,
    count: number,
  ): { prev: BusStop | null; ahead: { stop: BusStop; inM: number }[]; progress: number } | null {
    if (!bus.shape || along == null) return null;
    const stops = bus.shape.stops;
    const i = stops.findIndex((s) => s.d > along + 15);
    if (i < 0) return null;
    const prev = i > 0 ? stops[i - 1] : null;
    const ahead = stops.slice(i, i + count).map((stop) => ({ stop, inM: Math.max(0, stop.d - along) }));
    const from = prev ? prev.d : 0;
    const span = stops[i].d - from;
    return { prev, ahead, progress: span > 0 ? Math.min(1, Math.max(0, (along - from) / span)) : 0 };
  }

  scheduledHeadwayMin(shape: BusShape, nowMs: number): number {
    const c = klClock(nowMs);
    return shape.hw[dayType(c.weekday)][Math.floor(c.secOfDay / 3600) % 24] ?? 0;
  }

  private computeBunches(nowMs: number): void {
    const nowSec = nowMs / 1000;
    const byShape = new Map<BusShape, { bus: Bus; along: number }[]>();
    for (const bus of this.buses.values()) {
      bus.bunched = false;
      const last = this.latest(bus);
      if (!bus.shape || last.along == null || nowSec - last.ts > 150) continue;
      // Buses lay over together at the first and last stops; that isn't bunching.
      const stops = bus.shape.stops;
      const startD = stops.length ? stops[0].d : 0;
      const endD = stops.length ? stops[stops.length - 1].d : bus.shape.path.length;
      if (last.along < startD + TERMINAL_M || last.along > endD - TERMINAL_M) continue;
      let list = byShape.get(bus.shape);
      if (!list) byShape.set(bus.shape, (list = []));
      list.push({ bus, along: last.along });
    }
    const out: Bunch[] = [];
    for (const [shape, list] of byShape) {
      if (!shape.route || list.length < 2) continue;
      list.sort((x, y) => x.along - y.along);
      let i = 0;
      while (i < list.length - 1) {
        let j = i;
        while (j + 1 < list.length && list[j + 1].along - list[j].along < BUNCH_M && !this.duplicate(list[j].bus, list[j + 1].bus)) j++;
        if (j > i) {
          const group = list.slice(i, j + 1);
          const lead = group[group.length - 1];
          const near = shape.stops.reduce(
            (best, s) => (Math.abs(s.d - lead.along) < Math.abs(best.d - lead.along) ? s : best),
            shape.stops[0] ?? { name: '', d: Infinity, lng: 0, lat: 0 },
          );
          for (const g of group) g.bus.bunched = true;
          out.push({
            id: group.map((g) => g.bus.key).join('|'),
            route: shape.route,
            shape,
            buses: group.map((g) => g.bus),
            gapM: Math.round(lead.along - group[0].along),
            near: near?.name ?? '',
            pos: shape.path.pointAt(lead.along),
            scheduledMin: this.scheduledHeadwayMin(shape, nowMs),
          });
        }
        i = j + 1;
      }
    }
    out.sort((x, y) => x.route.short.localeCompare(y.route.short, undefined, { numeric: true }));
    this.bunches = out;
  }

  /** Same GPS fix twice under different ids is a data glitch, not bunching. */
  private duplicate(a: Bus, b: Bus): boolean {
    const ra = this.latest(a);
    const rb = this.latest(b);
    return ra.ts === rb.ts && ra.lat === rb.lat && ra.lng === rb.lng;
  }
}
