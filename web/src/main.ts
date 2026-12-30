import 'maplibre-gl/dist/maplibre-gl.css';
import './styles.css';

import type { PickingInfo } from '@deck.gl/core';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import {
  AttributionControl,
  LngLatBounds,
  Map as MapLibreMap,
  NavigationControl,
  setWorkerUrl,
  type GeoJSONSource,
} from 'maplibre-gl';
// MapLibre 6 finds its worker relative to its own module URL, which a bundler rewrites,
// so point it at the copy Vite emits.
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

import { BusNetwork, BusTracker, BUNCH_M, DISPLAY_DELAY_S, type BusRoute, type BusShape, type BusState } from './buses';
import type { LngLat } from './geo';
import { activeTrains, buildRail, nextStop, type RailLine, type Train } from './rail';
import { applyTheme, buildStyle, setBuildingsVisible } from './style';
import { themeAt, type LightMode, type Theme } from './theme';
import { formatAgo, formatMinutes, klClock } from './time';
import type { FeatureCollection } from 'geojson';
import type { BusJson, FeedKey, RailJson, ReliabilityJson, ReliabilityRoute } from './types';
import { Ui, type CardBody, type Visibility } from './ui';
import {
  BUS_COLORS,
  bunchRings,
  busInstances,
  lightingFor,
  metersPerPixel,
  trainInstances,
  vehicleLayers,
  type Ring,
  type VehicleInstance,
} from './vehicles';

setWorkerUrl(maplibreWorkerUrl);

const START = { center: [101.6965, 3.1445] as LngLat, zoom: 13.7, pitch: 62, bearing: -28 };
const MODE_KEY = 'kl3d.lightMode';

type Selection = { kind: 'train'; id: string } | { kind: 'bus'; key: string } | { kind: 'route'; key: string } | null;

async function loadJson<T>(name: string): Promise<T> {
  const res = await fetch(`${import.meta.env.BASE_URL}data/${name}`, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

const cssRgb = (c: readonly number[]) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;

function railGeoJson(lines: RailLine[]): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: lines.map((l, i) => ({
      type: 'Feature',
      id: i,
      properties: { line: l.id, color: l.hex },
      geometry: { type: 'LineString', coordinates: l.patterns[0].path.coords },
    })),
  };
}

function stationsGeoJson(rail: ReturnType<typeof buildRail>): FeatureCollection {
  const colorOf = new Map(rail.lines.map((l) => [l.id, l.hex]));
  // Merge interchange platforms that share a name and sit within ~150 m of each other.
  const merged: { name: string; lon: number; lat: number; lines: Set<string> }[] = [];
  for (const s of rail.stations.values()) {
    const m = merged.find(
      (x) => x.name === s.name && Math.abs(x.lon - s.lon) < 0.0015 && Math.abs(x.lat - s.lat) < 0.0015,
    );
    if (m) s.lines.forEach((l) => m.lines.add(l));
    else merged.push({ name: s.name, lon: s.lon, lat: s.lat, lines: new Set(s.lines) });
  }
  return {
    type: 'FeatureCollection',
    features: merged.map((s) => ({
      type: 'Feature',
      properties: { name: s.name, color: s.lines.size > 1 ? '#94a3b8' : colorOf.get([...s.lines][0]) ?? '#94a3b8' },
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    })),
  };
}

async function main(): Promise<void> {
  const [railJson, busJson] = await Promise.all([loadJson<RailJson>('rail.json'), loadJson<BusJson>('bus.json')]);
  const rail = buildRail(railJson);
  const net = new BusNetwork(busJson);
  const tracker = new BusTracker(net);

  const saved = localStorage.getItem(MODE_KEY);
  let mode: LightMode = saved === 'day' || saved === 'night' ? saved : 'auto';
  let theme: Theme = themeAt(mode, Date.now());
  let themeAtMs = Date.now();
  let vis: Visibility = { trains: true, kl: true, feeder: true, buildings: true };
  let selection: Selection = null;
  let following = false;
  let focusLine: string | null = null;
  let trains: Train[] = [];
  let busStates: BusState[] = [];

  const ui = new Ui(
    {
      onLayers: (v) => {
        vis = v;
        setBuildingsVisible(map, v.buildings);
      },
      onMode: (m) => {
        mode = m;
        localStorage.setItem(MODE_KEY, m);
        refreshTheme();
      },
      onLegend: (lineId) => focusOnLine(lineId),
      onBunch: (b) => {
        select({ kind: 'bus', key: b.buses[b.buses.length - 1].key });
        map.flyTo({ center: b.pos, zoom: Math.max(map.getZoom(), 16), duration: 1600 });
      },
      onReliabilityRow: (r) => select({ kind: 'route', key: r.key }, r),
    },
    mode,
  );
  ui.setTheme(theme.palette.daylight > 0.55);
  ui.setLegend(rail.lines);

  const map = new MapLibreMap({
    container: 'map',
    style: buildStyle(theme),
    ...START,
    maxPitch: 78,
    hash: 'view',
    attributionControl: false,
    canvasContextAttributes: { antialias: true },
  });
  map.addControl(
    new AttributionControl({
      compact: true,
      customAttribution:
        'Transit data: <a href="https://data.gov.my" target="_blank" rel="noopener">data.gov.my</a> · Prasarana (CC BY 4.0)',
    }),
    'bottom-right',
  );
  map.addControl(new NavigationControl({ visualizePitch: true }), 'bottom-right');

  const overlay = new MapLibreOverlay({
    interleaved: true,
    layers: [],
    effects: [lightingFor(theme)],
    pickingRadius: 8,
    onHover: (info: PickingInfo) => {
      const o = info.picked ? (info.object as VehicleInstance | undefined) : undefined;
      map.getCanvas().style.cursor = o ? 'pointer' : '';
      if (!o) return ui.hideTooltip();
      ui.showTooltip(info.x, info.y, describe(o));
    },
  });
  map.addControl(overlay);
  // Clicks go through MapLibre's click detection (which already ignores drags), then we ask
  // deck.gl what is under the pointer.
  map.on('click', (e) => {
    const info = overlay.pickObject({ x: e.point.x, y: e.point.y, radius: 8 });
    const o = info?.object as VehicleInstance | undefined;
    if (!o) return select(null);
    select(o.kind === 'train' ? { kind: 'train', id: o.id } : { kind: 'bus', key: o.id });
  });
  map.on('dragstart', () => {
    if (following) setFollowing(false);
  });

  function describe(o: VehicleInstance): string {
    if (o.kind === 'train') {
      const t = trains.find((x) => x.id === o.id);
      return t ? `${t.line.name} to ${t.pattern.to}` : 'Train';
    }
    const bus = tracker.buses.get(o.id);
    if (!bus) return 'Bus';
    return `${bus.route ? `Route ${bus.route.short}` : `Route ${bus.routeId || '?'}`} · ${bus.plate}`;
  }

  // ---------- theme ----------

  function refreshTheme(): void {
    theme = themeAt(mode, Date.now());
    themeAtMs = Date.now();
    applyTheme(map, theme);
    overlay.setProps({ effects: [lightingFor(theme)] });
    ui.setTheme(theme.palette.daylight > 0.55);
    ui.setMode(mode);
  }

  // ---------- selection ----------

  function showShapes(shapes: BusShape[], feed: FeedKey): void {
    const color = cssRgb(BUS_COLORS[feed]);
    (map.getSource('selected-route') as GeoJSONSource).setData({
      type: 'FeatureCollection',
      features: shapes.map((s) => ({
        type: 'Feature',
        properties: { color },
        geometry: { type: 'LineString', coordinates: s.path.coords },
      })),
    });
    (map.getSource('selected-stops') as GeoJSONSource).setData({
      type: 'FeatureCollection',
      features: shapes.flatMap((s) =>
        s.stops.map((st) => ({
          type: 'Feature' as const,
          properties: { name: st.name, color },
          geometry: { type: 'Point' as const, coordinates: [st.lng, st.lat] },
        })),
      ),
    });
  }

  function clearShapes(): void {
    const empty: FeatureCollection = { type: 'FeatureCollection', features: [] };
    (map.getSource('selected-route') as GeoJSONSource | undefined)?.setData(empty);
    (map.getSource('selected-stops') as GeoJSONSource | undefined)?.setData(empty);
  }

  function dimLines(keep: string | null): void {
    rail.lines.forEach((l, i) => map.setFeatureState({ source: 'rail-lines', id: i }, { dim: keep !== null && l.id !== keep }));
  }

  function focusOnLine(lineId: string | null): void {
    focusLine = lineId;
    ui.setLegendActive(lineId);
    dimLines(lineId);
    const line = rail.lines.find((l) => l.id === lineId);
    if (!line) return;
    const [sw, ne] = line.patterns[0].path.bounds();
    const padding = window.innerWidth > 900 ? { top: 80, bottom: 80, left: 380, right: 420 } : 40;
    map.fitBounds(new LngLatBounds(sw, ne), { padding, pitch: 50, duration: 1400 });
  }

  let followEaseUntil = 0;
  function setFollowing(on: boolean): void {
    following = on;
    ui.setActionPressed(0, on);
    if (on) {
      const p = selectedPosition();
      if (p) map.easeTo({ center: p, zoom: Math.max(map.getZoom(), 15.6), pitch: 64, duration: 900 });
      followEaseUntil = Date.now() + 950;
    }
  }

  function select(sel: Selection, rel?: ReliabilityRoute): void {
    selection = sel;
    following = false;
    clearShapes();
    dimLines(focusLine);
    if (!sel) {
      ui.closeCard();
      return;
    }
    const actions = [{ label: 'Follow', onClick: () => setFollowing(!following) }];
    if (sel.kind === 'train') {
      const t = trains.find((x) => x.id === sel.id);
      if (!t) return select(null);
      dimLines(t.line.id);
      ui.openCard({
        color: t.line.hex,
        title: t.line.name,
        subtitle: `To ${t.pattern.to} · ${t.line.category}`,
        actions,
        onClose: () => select(null),
      });
    } else if (sel.kind === 'bus') {
      const bus = tracker.buses.get(sel.key);
      if (!bus) return select(null);
      if (bus.shape) showShapes([bus.shape], bus.feed);
      ui.openCard({
        color: cssRgb(BUS_COLORS[bus.feed]),
        pill: { text: bus.route?.short ?? (bus.routeId || '?'), feed: bus.feed },
        title: bus.route?.long || net.feeds[bus.feed].name,
        subtitle: `${net.feeds[bus.feed].name} · ${bus.plate}`,
        actions,
        onClose: () => select(null),
      });
    } else {
      const route = net.routes.get(sel.key);
      if (!route) return select(null);
      showShapes(route.shapes, route.feed);
      fitShapes(route);
      ui.openCard({
        color: cssRgb(BUS_COLORS[route.feed]),
        pill: { text: route.short, feed: route.feed },
        title: route.long,
        subtitle: net.feeds[route.feed].name,
        actions: [],
        onClose: () => select(null),
      });
      routeRel = rel ?? null;
    }
    updateCard(Date.now());
  }
  let routeRel: ReliabilityRoute | null = null;

  function fitShapes(route: BusRoute): void {
    const b = new LngLatBounds();
    for (const s of route.shapes) for (const c of s.path.coords) b.extend(c);
    if (b.isEmpty()) return;
    const wide = window.innerWidth > 900;
    const padding = wide ? { top: 80, bottom: 120, left: 380, right: 420 } : { top: 180, bottom: 140, left: 24, right: 24 };
    map.fitBounds(b, { padding, pitch: 45, duration: 1400 });
  }

  function selectedPosition(): LngLat | null {
    if (selection?.kind === 'train') {
      const id = selection.id;
      const t = trains.find((x) => x.id === id);
      return t ? t.pattern.path.pointAt(t.d) : null;
    }
    if (selection?.kind === 'bus') {
      const key = selection.key;
      return busStates.find((s) => s.bus.key === key)?.pos ?? null;
    }
    return null;
  }

  function updateCard(nowMs: number): void {
    if (!selection) return;
    let body: CardBody | null = null;
    if (selection.kind === 'train') {
      const id = selection.id;
      const t = trains.find((x) => x.id === id);
      if (!t) {
        select(null);
        return;
      }
      const { stop, inSec } = nextStop(t);
      const w = (t.pattern.service[t.service] ?? []).find(([s, e]) => t.dep >= s && t.dep < e);
      body = {
        rows: [
          t.dwelling ? ['At station', stop.name] : ['Next station', `${stop.name} · ${formatMinutes(inSec)}`],
          ['Speed', `${Math.round(t.speed * 3.6)} km/h`],
          ['Trains every', w ? `${Math.round(w[2] / 60)} min` : '–'],
          ['Terminus', t.pattern.to],
        ],
        note: "Position estimated from the timetable. Prasarana doesn't publish live train locations yet.",
      };
    } else if (selection.kind === 'bus') {
      const bus = tracker.buses.get(selection.key);
      if (!bus) {
        select(null);
        return;
      }
      const latest = tracker.latest(bus);
      const next = tracker.nextStop(bus);
      const hw = bus.shape ? tracker.scheduledHeadwayMin(bus.shape, nowMs) : 0;
      body = {
        rows: [
          ['Next stop', next?.name ?? '–'],
          ['Speed', `${Math.round(latest.speedMs * 3.6)} km/h`],
          ['GPS report', formatAgo(nowMs / 1000 - latest.ts)],
          ['Timetable', hw ? `every ${hw < 10 ? hw.toFixed(1) : Math.round(hw)} min this hour` : 'no trips scheduled this hour'],
        ],
        warn: bus.bunched ? `Bunched: another bus on this route is less than ${BUNCH_M} m away.` : undefined,
        note: `Drawn ${DISPLAY_DELAY_S} s behind live GPS so it can move smoothly between 30-second reports.`,
      };
    } else {
      const route = net.routes.get(selection.key);
      if (!route) return;
      const live = [...tracker.buses.values()].filter((b) => b.route === route).length;
      const r = routeRel;
      body = {
        rows: [
          ['Buses on the road now', String(live)],
          ...(r
            ? ([
                ['Promised gap', `${r.promisedMin.toFixed(1)} min`],
                ['Recorded gap', `${r.actualMin.toFixed(1)} min`],
                ['Extra wait', `${r.ewtMin >= 0 ? '+' : ''}${r.ewtMin.toFixed(1)} min`],
                ['Bunched gaps', `${Math.round(r.bunchedPct)}%`],
                ['Gaps measured', String(r.gaps)],
              ] as [string, string][])
            : []),
        ],
      };
    }
    if (body) ui.updateCard(body);
  }

  // ---------- data ----------

  tracker.onChange = () => ui.setBunches(tracker.bunches);
  tracker.start();
  loadJson<ReliabilityJson>('reliability.json')
    .then((r) => ui.setReliability(r))
    .catch(() => ui.setReliability(null));

  map.on('load', () => {
    (map.getSource('rail-lines') as GeoJSONSource).setData(railGeoJson(rail.lines));
    (map.getSource('stations') as GeoJSONSource).setData(stationsGeoJson(rail));
    ui.doneLoading();
    requestAnimationFrame(frame);
  });

  // ---------- animation loop ----------

  let lastFrame = 0;
  let lastUi = 0;
  function frame(ts: number): void {
    requestAnimationFrame(frame);
    if (ts - lastFrame < 15) return; // cap at ~60 fps on high-refresh displays
    lastFrame = ts;
    const now = Date.now();
    const clock = klClock(now);

    trains = vis.trains ? activeTrains(rail.lines, clock) : [];
    const nowSec = now / 1000;
    const counts: Record<FeedKey, number> = { kl: 0, feeder: 0 };
    busStates = [];
    for (const bus of tracker.buses.values()) {
      if (!bus.reports.length) continue;
      counts[bus.feed]++;
      if (vis[bus.feed]) busStates.push(tracker.stateAt(bus, nowSec - DISPLAY_DELAY_S, nowSec));
    }

    const mpp = metersPerPixel(map.getZoom(), map.getCenter().lat);
    const instances: VehicleInstance[] = [];
    const rings: Ring[] = [];
    trainInstances(trains, mpp, selection?.kind === 'train' ? selection.id : null, instances);
    busInstances(busStates, mpp, selection?.kind === 'bus' ? selection.key : null, instances);
    bunchRings(busStates, now, rings);
    const selPos = selectedPosition();
    if (selPos) rings.push({ position: selPos, color: [255, 255, 255, 240], radius: 19 + 3 * Math.sin(now / 300) });
    overlay.setProps({ layers: vehicleLayers(instances, rings, theme.palette.daylight) });

    // Let the initial zoom-in finish before locking the camera onto the vehicle.
    if (following && selPos && now > followEaseUntil && !map.isZooming()) map.jumpTo({ center: selPos });

    if (ts - lastUi > 250) {
      lastUi = ts;
      ui.setClock(now);
      ui.setStats(trains.length, counts, tracker.status, now);
      updateCard(now);
      if (mode === 'auto' && now - themeAtMs > 60_000) refreshTheme();
    }
  }
}

main().catch((err) => {
  console.error(err);
  const el = document.getElementById('loading');
  if (el) el.textContent = `Could not start: ${err instanceof Error ? err.message : String(err)}`;
});
