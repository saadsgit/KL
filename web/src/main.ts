import 'maplibre-gl/dist/maplibre-gl.css';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import '@fontsource-variable/unbounded';
import './styles.css';

import type { PickingInfo } from '@deck.gl/core';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import type { FeatureCollection } from 'geojson';
import {
  AttributionControl,
  LngLatBounds,
  Map as MapLibreMap,
  NavigationControl,
  setWorkerUrl,
  type GeoJSONSource,
  type PaddingOptions,
} from 'maplibre-gl';
// MapLibre 6 finds its worker relative to its own module URL, which a bundler rewrites,
// so point it at the copy Vite emits.
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

import { BusNetwork, BusTracker, DISPLAY_DELAY_S, type BusShape, type BusState } from './buses';
import { Controls, loadMode, loadPrefs, type Prefs } from './controls';
import { badge, fmtMin, h, routeBadge, signedMin } from './dom';
import type { LngLat } from './geo';
import { HALF_SHEET_VIEWS, Panel, type BusSummary, type LineDetail, type LineRow, type PanelHost, type View } from './panel';
import {
  activeTrains,
  arrivalsAt,
  buildRail,
  buildStations,
  headwayNow,
  serviceHours,
  stopsAhead,
  terminusArrival,
  upcomingAt,
  type RailLine,
  type RailPattern,
  type Station,
  type Train,
} from './rail';
import { SearchIndex } from './search';
import { applyTheme, buildStyle, setBuildingsVisible } from './style';
import { themeAt, type LightMode, type Theme } from './theme';
import { formatAgo, formatDistance, formatKlDate, formatMinutes, formatSecOfDay, klClock } from './time';
import { Tour, type TourTarget } from './tour';
import type { BusJson, FeedKey, RailJson, ReliabilityJson } from './types';
import { BUS_COLORS, lightingFor, metersPerPixel, VehicleScene, type Selected, type VehicleInstance } from './vehicles';

setWorkerUrl(maplibreWorkerUrl);

const START = { center: [101.6965, 3.1445] as LngLat, zoom: 13.7, pitch: 62, bearing: -28 };
// First visits fly in from high above the Klang Valley.
const INTRO = { center: [101.655, 3.1] as LngLat, zoom: 11.2, pitch: 15, bearing: -100 };
// The city tour keeps to central Kuala Lumpur, where the skyline is.
const CENTRAL: [LngLat, LngLat] = [
  [101.62, 3.07],
  [101.76, 3.2],
];
const FEEDS: FeedKey[] = ['kl', 'feeder'];
const NO_PADDING: PaddingOptions = { top: 0, bottom: 0, left: 0, right: 0 };

async function loadJson<T>(name: string): Promise<T> {
  const res = await fetch(`${import.meta.env.BASE_URL}data/${name}`, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

const cssRgb = (c: readonly number[]) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
const inside = (p: LngLat) => p[0] > CENTRAL[0][0] && p[0] < CENTRAL[1][0] && p[1] > CENTRAL[0][1] && p[1] < CENTRAL[1][1];
const phone = () => matchMedia('(max-width: 760px)').matches;
const isVehicle = (v: View) => v.kind === 'train' || v.kind === 'bus';
const sameView = (a: View, b: View) => JSON.stringify(a) === JSON.stringify(b);
const eta = (sec: number | undefined) => (sec === undefined ? '–' : formatMinutes(sec));
// Station codes run from the end a line is usually listed from: KJ1 Gombak, AG1 Sentul Timur.
const stopNumber = (id: string) => parseInt(id.replace(/^\D+/, ''), 10) || 0;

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

function stationsGeoJson(stations: Station[]): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: stations.map((s, i) => ({
      type: 'Feature',
      id: i,
      properties: { key: s.key, name: s.name, color: s.lines[0]?.hex ?? '#94a3b8', interchange: s.lines.length > 1 },
      geometry: { type: 'Point', coordinates: [s.lng, s.lat] },
    })),
  };
}

/** The stations of a line in the order they're listed, and where each station sits in that list. */
interface LineLayout {
  down: RailPattern;
  up: RailPattern | null;
  index: Map<string, number>;
  upIndex: Map<string, number>;
}

interface Tip {
  x: number;
  y: number;
  lead: Node;
  title: string;
  detail: string;
}

async function main(): Promise<void> {
  const [railJson, busJson] = await Promise.all([loadJson<RailJson>('rail.json'), loadJson<BusJson>('bus.json')]);
  const rail = buildRail(railJson);
  const stations = buildStations(rail.lines, rail.stations);
  const stationByKey = new Map(stations.map((s) => [s.key, s]));
  const stationOfStop = new Map<string, Station>();
  for (const s of stations) for (const id of s.ids) stationOfStop.set(id, s);
  const layouts = new Map<string, LineLayout>();
  for (const line of rail.lines) {
    const [down, up = null] = [...line.patterns].sort((a, b) => stopNumber(a.stops[0].id) - stopNumber(b.stops[0].id));
    layouts.set(line.id, {
      down,
      up,
      index: new Map(down.stops.map((s, i) => [s.id, i])),
      upIndex: new Map((up?.stops ?? []).map((s, i) => [s.id, i])),
    });
  }
  const net = new BusNetwork(busJson);
  const tracker = new BusTracker(net);
  const scene = new VehicleScene();
  const search = new SearchIndex(rail.lines, stations, net.routes.values());

  let mode: LightMode = loadMode();
  let prefs: Prefs = loadPrefs();
  let theme: Theme = themeAt(mode, Date.now());
  let themeAtMs = Date.now();
  let reliability: ReliabilityJson | null | undefined = undefined;
  let view: View = { kind: 'home' };
  let previewLine: string | null = null;
  let following = false;
  let followEaseUntil = 0;
  let trains: Train[] = [];
  let busStates: BusState[] = [];
  let feedCounts: Record<FeedKey, number> = { kl: 0, feeder: 0 };
  let mapReady = false;
  let tourSelecting = false;
  let tourStoppedAt = 0;

  const controls = new Controls(
    {
      onPrefs: (p) => {
        prefs = p;
        setBuildingsVisible(map, p.buildings);
      },
      onMode: (m) => {
        mode = m;
        refreshTheme();
      },
      onTour: () => tour.toggle(),
    },
    mode,
    prefs,
  );
  controls.setTheme(theme.palette.daylight > 0.55, theme.palette);

  const hasView = /(^#|&)view=/.test(location.hash);
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const map = new MapLibreMap({
    container: 'map',
    style: buildStyle(theme),
    ...(hasView || reduceMotion ? START : INTRO),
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

  // ---------- hover tooltips ----------

  let tipVehicle: Tip | null = null;
  let tipStation: Tip | null = null;
  const renderTip = () => {
    const t = tipVehicle ?? tipStation;
    map.getCanvas().style.cursor = t ? 'pointer' : '';
    if (t) controls.showTooltip(t.x, t.y, t.lead, t.title, t.detail);
    else controls.hideTooltip();
  };

  function vehicleTip(o: VehicleInstance, x: number, y: number): Tip | null {
    if (o.kind === 'train') {
      const t = trains.find((v) => v.id === o.id);
      return t ? { x, y, lead: badge(t.line.badge, t.line.hex, t.line.ink), title: t.line.name, detail: `to ${t.pattern.to}` } : null;
    }
    const bus = tracker.buses.get(o.id);
    if (!bus) return null;
    return {
      x,
      y,
      lead: routeBadge(bus.route?.short ?? (bus.routeId || '?'), bus.feed),
      title: bus.route?.long || net.feeds[bus.feed].name,
      detail: bus.plate,
    };
  }

  const overlay = new MapLibreOverlay({
    interleaved: true,
    layers: [],
    effects: [lightingFor(theme)],
    pickingRadius: 8,
    onHover: (info: PickingInfo) => {
      const o = info.picked ? (info.object as VehicleInstance | undefined) : undefined;
      tipVehicle = o ? vehicleTip(o, info.x, info.y) : null;
      renderTip();
    },
  });
  map.addControl(overlay);

  function stationAt(p: { x: number; y: number }, r: number): Station | null {
    if (!mapReady) return null;
    const f = map.queryRenderedFeatures(
      [
        [p.x - r, p.y - r],
        [p.x + r, p.y + r],
      ],
      { layers: ['station-circle'] },
    )[0];
    return f ? (stationByKey.get(String(f.properties?.key)) ?? null) : null;
  }

  // Look for a station under the pointer at most once a frame.
  let pointer: { x: number; y: number } | null = null;
  map.on('mousemove', (e) => {
    if (!pointer) {
      requestAnimationFrame(() => {
        const p = pointer!;
        pointer = null;
        const s = stationAt(p, 5);
        tipStation = s
          ? {
              x: p.x,
              y: p.y,
              lead: h('span', { class: 'mini-badges' }, ...s.lines.map((l) => badge(l.badge, l.hex, l.ink, 'mini'))),
              title: s.name,
              detail: '',
            }
          : null;
        renderTip();
      });
    }
    pointer = { x: e.point.x, y: e.point.y };
  });
  map.getCanvasContainer().addEventListener('mouseleave', () => {
    tipVehicle = tipStation = null;
    renderTip();
  });

  // ---------- clicks ----------

  // Clicks go through MapLibre's click detection (which already ignores drags), then we ask
  // deck.gl what is under the pointer, then the station layer.
  map.on('click', (e) => {
    // A tap that stopped the tour only stops the tour.
    if (performance.now() - tourStoppedAt < 700) return;
    const info = overlay.pickObject({ x: e.point.x, y: e.point.y, radius: 8 });
    const o = info?.object as VehicleInstance | undefined;
    const s = o ? null : stationAt(e.point, phone() ? 12 : 6);
    if (!o && !s) return panel.dismissSelection();
    const next: View = o ? (o.kind === 'train' ? { kind: 'train', id: o.id } : { kind: 'bus', key: o.id }) : { kind: 'station', key: s!.key };
    panel.show(next, { replace: isVehicle(panel.view) || panel.view.kind === 'station' });
    // On phones the sheet now covers the bottom of the map; bring what was tapped into view.
    if (phone() && e.point.y > window.innerHeight - covered().bottom - 30) {
      map.easeTo({ center: e.lngLat, offset: freeOffset(), duration: 700 });
    }
  });
  map.on('dragstart', () => {
    if (following) setFollowing(false);
  });
  // The tour frames vehicles with map padding; make sure none is left once it ends, even if a
  // drag interrupted the easing back.
  map.on('moveend', () => {
    const p = map.getPadding();
    if (!tour.active && (p.top || p.bottom || p.left || p.right)) map.easeTo({ padding: NO_PADDING, duration: 400 });
  });
  // Any touch on the map hands the camera back to the user.
  for (const type of ['pointerdown', 'wheel', 'touchstart']) {
    map.getCanvasContainer().addEventListener(
      type,
      () => {
        if (!tour.active) return;
        tour.stop();
        tourStoppedAt = performance.now();
      },
      { passive: true },
    );
  }

  // ---------- the free part of the map ----------

  const panelEl = document.getElementById('panel')!;

  /** How much of the map the panel covers: its width on the left, or the sheet on phones. */
  function covered(): { left: number; bottom: number } {
    if (phone()) {
      const half = !document.body.classList.contains('sheet-peek') && HALF_SHEET_VIEWS.has(document.body.dataset.view ?? '');
      // A full-height sheet hides the map; frame things for when it is folded again.
      return { left: 0, bottom: half ? Math.round(window.innerHeight * 0.5) : panel.peekHeight };
    }
    return { left: panel.isOpen ? panelEl.offsetLeft + panelEl.offsetWidth : 0, bottom: 0 };
  }

  /** Offset from the middle of the map to the middle of its uncovered part. */
  function freeOffset(): [number, number] {
    const c = covered();
    return [c.left / 2, -c.bottom / 2];
  }

  function fitPadding(): PaddingOptions {
    const c = covered();
    return phone() ? { top: 80, bottom: c.bottom + 24, left: 24, right: 24 } : { top: 90, bottom: 80, left: c.left + 56, right: 72 };
  }

  // ---------- tour ----------

  const tour = new Tour(map, {
    pick: (kind, avoid, line) => pickTourTarget(kind, avoid, line),
    select: (t) => {
      tourSelecting = true;
      const next: View = t.kind === 'train' ? { kind: 'train', id: t.id } : { kind: 'bus', key: t.key };
      panel.show(next, { replace: isVehicle(panel.view), expand: false });
      tourSelecting = false;
      updateCaption();
    },
    onChange: (on) => {
      controls.setTour(on);
      if (on) {
        following = false;
        panel.setSheet(false);
      }
      updateCaption();
      panel.update();
    },
    // Chase framing: the vehicle sits low in the free part of the map with the track ahead
    // visible above it.
    framing: () => {
      const c = covered();
      const height = window.innerHeight;
      return phone()
        ? { top: Math.round((height - c.bottom) * 0.22), bottom: c.bottom, left: 0, right: 0 }
        : { top: Math.round(height * 0.3), bottom: 0, left: c.left, right: 0 };
    },
  });

  function pickTourTarget(kind: TourTarget['kind'], avoid: Set<string>, line: string | null): TourTarget | null {
    if (kind === 'train') {
      if (!prefs.trains && !line) return null;
      // A moving train with at least five minutes left to run, so the shot doesn't end at a terminus.
      const options = trains.filter(
        (t) =>
          !avoid.has(t.id) &&
          !t.dwelling &&
          t.speed > 5 &&
          t.pattern.total - t.tau > 300 &&
          (line ? t.line.id === line : inside(t.pattern.path.pointAt(t.d))),
      );
      const t = options[Math.floor(Math.random() * options.length)];
      return t ? { kind: 'train', id: t.id } : null;
    }
    const options = busStates.filter(
      (s) => !avoid.has(s.bus.key) && !s.stale && s.along != null && tracker.latest(s.bus).speedMs > 2.5 && inside(s.pos),
    );
    const s = options[Math.floor(Math.random() * options.length)];
    return s ? { kind: 'bus', key: s.bus.key } : null;
  }

  function updateCaption(): void {
    if (!tour.active) return controls.setCaption(null);
    const t = tour.current;
    const ridden = rail.lines.find((l) => l.id === tour.line);
    let lead: HTMLElement | undefined;
    let title = ridden ? `Riding the ${ridden.name}` : 'Finding something to follow…';
    let detail = '';
    if (t?.kind === 'train') {
      const train = trains.find((x) => x.id === t.id);
      if (train) {
        lead = badge(train.line.badge, train.line.hex, train.line.ink);
        title = train.line.name;
        detail = `to ${train.pattern.to}`;
      }
    } else if (t?.kind === 'bus') {
      const bus = tracker.buses.get(t.key);
      if (bus) {
        lead = routeBadge(bus.route?.short ?? '?', bus.feed);
        title = bus.route?.long || net.feeds[bus.feed].name;
        detail = net.feeds[bus.feed].name;
      }
    }
    controls.setCaption({ lead, title, detail, onStop: () => tour.stop() });
  }

  // ---------- theme ----------

  function refreshTheme(): void {
    theme = themeAt(mode, Date.now());
    themeAtMs = Date.now();
    applyTheme(map, theme);
    overlay.setProps({ effects: [lightingFor(theme)] });
    controls.setTheme(theme.palette.daylight > 0.55, theme.palette);
  }

  // ---------- what the panel shows, on the map ----------

  function showShapes(shapes: BusShape[], feed: FeedKey): void {
    const color = cssRgb(BUS_COLORS[feed]);
    (map.getSource('selected-route') as GeoJSONSource).setData({
      type: 'FeatureCollection',
      features: shapes.map((s) => ({ type: 'Feature', properties: { color }, geometry: { type: 'LineString', coordinates: s.path.coords } })),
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
    (map.getSource('selected-route') as GeoJSONSource).setData(empty);
    (map.getSource('selected-stops') as GeoJSONSource).setData(empty);
  }

  /** Rail lines that stay bright; null when nothing is in focus. */
  function litLines(): Set<string> | null {
    if (previewLine) return new Set([previewLine]);
    switch (view.kind) {
      case 'line':
        return new Set([view.id]);
      case 'station':
        return new Set(stationByKey.get(view.key)?.lines.map((l) => l.id) ?? []);
      case 'train':
        return new Set([view.id.split('.')[0]]);
      case 'bus':
      case 'route':
        return new Set();
      default:
        return null;
    }
  }

  let dimKey = '';
  function applyDims(): void {
    if (!mapReady) return;
    const lit = litLines();
    const picked = view.kind === 'station' ? view.key : '';
    const key = `${lit ? [...lit].join(',') : '*'}|${picked}`;
    if (key === dimKey) return;
    dimKey = key;
    rail.lines.forEach((l, i) => map.setFeatureState({ source: 'rail-lines', id: i }, { dim: !!lit && !lit.has(l.id) }));
    stations.forEach((s, i) =>
      map.setFeatureState({ source: 'stations', id: i }, { dim: !!lit && !s.lines.some((l) => lit.has(l.id)), picked: s.key === picked }),
    );
  }

  function applyView(): void {
    if (!mapReady) return;
    clearShapes();
    if (view.kind === 'bus') {
      const bus = tracker.buses.get(view.key);
      if (bus?.shape) showShapes([bus.shape], bus.feed);
    } else if (view.kind === 'route') {
      const route = net.routes.get(view.key);
      if (route) showShapes(route.shapes, route.feed);
    }
    applyDims();
  }

  function moveTo(v: View): void {
    // The tour frames vehicles with map padding. Camera moves here place things with offsets
    // instead, so drop any padding it left behind (the flight that follows hides the change).
    if (!tour.active && v.kind !== 'station' && !isVehicle(v)) map.setPadding(NO_PADDING);
    if (v.kind === 'line') {
      const lay = layouts.get(v.id);
      if (!lay) return;
      const [sw, ne] = lay.down.path.bounds();
      map.fitBounds(new LngLatBounds(sw, ne), { padding: fitPadding(), pitch: 50, bearing: map.getBearing(), duration: 1600 });
    } else if (v.kind === 'station') {
      const s = stationByKey.get(v.key);
      if (s) {
        map.flyTo({
          center: [s.lng, s.lat],
          zoom: Math.max(map.getZoom(), 15.4),
          pitch: Math.max(map.getPitch(), 55),
          offset: freeOffset(),
          padding: NO_PADDING,
          duration: 1600,
        });
      }
    } else if (v.kind === 'route') {
      const route = net.routes.get(v.key);
      if (!route) return;
      const b = new LngLatBounds();
      for (const s of route.shapes) for (const c of s.path.coords) b.extend(c);
      if (!b.isEmpty()) map.fitBounds(b, { padding: fitPadding(), pitch: 45, duration: 1500 });
    } else if (isVehicle(v)) setFollowing(true);
  }

  function selectedPosition(): LngLat | null {
    if (view.kind === 'train') {
      const id = view.id;
      const t = trains.find((x) => x.id === id);
      return t ? t.pattern.path.pointAt(t.d) : null;
    }
    if (view.kind === 'bus') {
      const bus = tracker.buses.get(view.key);
      if (!bus?.reports.length) return null;
      const nowSec = Date.now() / 1000;
      return tracker.stateAt(bus, nowSec - DISPLAY_DELAY_S, nowSec).pos;
    }
    return null;
  }

  function setFollowing(on: boolean): void {
    if (on) tour.stop();
    following = on;
    if (on) {
      const p = selectedPosition();
      if (p) {
        map.easeTo({
          center: p,
          zoom: Math.max(map.getZoom(), 15.8),
          pitch: Math.max(map.getPitch(), 60),
          offset: freeOffset(),
          padding: NO_PADDING,
          duration: 1000,
        });
      }
      followEaseUntil = Date.now() + 1050;
    }
    panel.update();
  }

  // ---------- numbers for the panel ----------

  function liveOnRoute(routeKey: string): number {
    let n = 0;
    for (const b of tracker.buses.values()) if (b.route?.key === routeKey && b.reports.length) n++;
    return n;
  }

  function lineRows(): LineRow[] {
    const clock = klClock(Date.now());
    const byLine = new Map<RailLine, number>();
    for (const t of trains) byLine.set(t.line, (byLine.get(t.line) ?? 0) + 1);
    return rail.lines.map((line) => ({
      line,
      trains: byLine.get(line) ?? 0,
      headway: headwayNow(line, clock),
      liveBuses: line.liveRoute ? liveOnRoute(line.liveRoute) : undefined,
    }));
  }

  function lineDetail(id: string): LineDetail | null {
    const line = rail.lines.find((l) => l.id === id);
    const lay = layouts.get(id);
    if (!line || !lay) return null;
    const clock = klClock(Date.now());
    const stops = lay.down.stops;
    const last = stops.length - 1;
    const upLast = (lay.up?.stops.length ?? 0) - 1;
    const onLine = trains.filter((t) => t.line === line);
    const hours = serviceHours(line, clock);
    return {
      line,
      ends: [stops[0].name, stops[last].name],
      trains: onLine.length,
      headway: headwayNow(line, clock),
      hours: hours ? `first ${formatSecOfDay(hours[0])} · last ${formatSecOfDay(hours[1])}` : null,
      liveBuses: line.liveRoute ? liveOnRoute(line.liveRoute) : undefined,
      stations: stops.map((stop, i) => {
        const st = stationOfStop.get(stop.id);
        const j = lay.upIndex.get(stop.id);
        // No train leaves a terminus towards the end it is at.
        const down = line.liveRoute || i === last ? '' : eta(upcomingAt(lay.down, i, clock, 3600, 1)[0]);
        const up = line.liveRoute || !lay.up || j === undefined || j === upLast ? '' : eta(upcomingAt(lay.up, j, clock, 3600, 1)[0]);
        return { key: st?.key ?? stop.id, name: stop.name, others: st ? st.lines.filter((l) => l !== line) : [], down, up };
      }),
      markers: onLine.flatMap((t) => {
        const s = t.pattern.stops;
        const i = t.stopIdx;
        const j = Math.min(i + 1, s.length - 1);
        const span = s[j].d - s[i].d;
        const f = t.dwelling || span <= 0 ? 0 : Math.min(1, Math.max(0, (t.d - s[i].d) / span));
        const a = lay.index.get(s[i].id);
        const b = lay.index.get(s[j].id);
        if (a === undefined || b === undefined) return [];
        return [{ id: t.id, pos: a + (b - a) * f, down: t.pattern === lay.down, dwelling: t.dwelling }];
      }),
    };
  }

  function statusLine(nowMs: number): [string, 'on' | 'warn' | 'off'] {
    const oks = FEEDS.map((f) => tracker.status[f]).filter((s) => s.lastOk);
    if (!oks.length) {
      const err = tracker.status.kl.error || tracker.status.feeder.error;
      return [err ? `Live feed: ${err}` : 'Connecting to the live feed…', 'off'];
    }
    const fresh = oks.some((s) => s.ok && nowMs / 1000 - s.headerTs < 180);
    const newest = Math.max(...oks.map((s) => s.headerTs));
    const retrying = FEEDS.some((f) => tracker.status[f].error);
    return [`${formatKlDate(nowMs)} · buses updated ${formatAgo(nowMs / 1000 - newest)}${retrying ? ' · retrying' : ''}`, fresh ? 'on' : 'warn'];
  }

  // ---------- the panel ----------

  const host: PanelHost = {
    counts: () => ({
      trains: trains.length,
      kl: feedCounts.kl,
      feeder: feedCounts.feeder,
      mix: lineRows().map((r) => ({ color: r.line.hex, count: r.liveBuses ?? r.trains })),
    }),
    lineRows,
    busSummary: () =>
      FEEDS.map((feed): BusSummary => {
        const routes = new Set<string>();
        for (const b of tracker.buses.values()) if (b.feed === feed && b.route) routes.add(b.route.key);
        return { feed, name: net.feeds[feed].name, buses: feedCounts[feed], routes: routes.size };
      }),
    bunches: () => tracker.bunches,
    reliability: () => reliability,
    line: lineDetail,
    station: (key) => {
      const station = stationByKey.get(key);
      if (!station) return null;
      const busLine = station.lines.find((l) => l.liveRoute);
      return {
        station,
        arrivals: arrivalsAt(station, klClock(Date.now()), 3600, 3).map((a) => ({ line: a.line, to: a.pattern.to, times: a.inSec.map(formatMinutes) })),
        note: busLine ? `The ${busLine.name} runs buses, which are shown live on the map.` : undefined,
      };
    },
    train: (id) => {
      const t = trains.find((x) => x.id === id);
      if (!t) return null;
      const { prev, ahead, progress } = stopsAhead(t, 4);
      const w = (t.pattern.service[t.service] ?? []).find(([s, e]) => t.dep >= s && t.dep < e);
      return {
        line: t.line,
        to: t.pattern.to,
        timeline: {
          color: t.line.hex,
          from: { name: prev.name, when: t.dwelling ? 'now' : 'left', at: t.dwelling },
          ahead: (t.dwelling ? ahead.slice(1) : ahead).slice(0, 3).map((a) => ({ name: a.stop.name, when: formatMinutes(a.inSec) })),
          progress,
        },
        stats: [
          ['Speed', `${Math.round(t.speed * 3.6)} km/h`],
          ['Every', w ? `${Math.round(w[2] / 60)} min` : '–'],
          ['Terminus', formatSecOfDay(terminusArrival(t))],
        ],
      };
    },
    bus: (key) => {
      const bus = tracker.buses.get(key);
      if (!bus?.reports.length) return null;
      const nowMs = Date.now();
      const state = tracker.stateAt(bus, nowMs / 1000 - DISPLAY_DELAY_S, nowMs / 1000);
      const latest = tracker.latest(bus);
      const sa = tracker.stopsAhead(bus, state.along, 3);
      const hw = bus.shape ? tracker.scheduledHeadwayMin(bus.shape, nowMs) : 0;
      const feedName = net.feeds[bus.feed].name;
      return {
        feed: bus.feed,
        short: bus.route?.short ?? (bus.routeId || '?'),
        title: bus.route?.long || feedName,
        subtitle: `${feedName} · ${bus.plate}`,
        routeKey: bus.route?.key ?? null,
        timeline: sa
          ? {
              color: cssRgb(BUS_COLORS[bus.feed]),
              from: { name: sa.prev?.name ?? 'Start of route', when: 'passed', at: false },
              ahead: sa.ahead.map((a) => ({ name: a.stop.name, when: formatDistance(a.inM) })),
              progress: sa.progress,
            }
          : undefined,
        stats: [
          ['Speed', `${Math.round(latest.speedMs * 3.6)} km/h`],
          ['GPS fix', formatAgo(nowMs / 1000 - latest.ts)],
          ['Due every', hw ? `${fmtMin(hw)} min` : '–'],
        ],
        bunched: bus.bunched,
      };
    },
    route: (key) => {
      const route = net.routes.get(key);
      if (!route) return null;
      const nowMs = Date.now();
      const nowSec = nowMs / 1000;
      const rel = reliability?.routes.find((r) => r.key === key) ?? null;
      const due = route.shapes.map((s) => tracker.scheduledHeadwayMin(s, nowMs)).filter((x) => x > 0);
      const buses = [...tracker.buses.values()].filter((b) => b.route === route && b.reports.length);
      return {
        feed: route.feed,
        short: route.short,
        title: route.long,
        subtitle: net.feeds[route.feed].name,
        stats: [
          ['On the road', String(buses.length)],
          ['Due every', due.length ? `${fmtMin(Math.min(...due))} min` : '–'],
          ['Recorded gap', rel ? `${fmtMin(rel.actualMin)} min` : '–'],
          ['Extra wait', rel ? `${signedMin(rel.ewtMin)} min` : '–'],
          ['Bunched', rel ? `${Math.round(rel.bunchedPct)}%` : '–'],
          ['Gaps measured', rel ? String(rel.gaps) : '–'],
        ],
        note: rel
          ? `Reliability from ${rel.gaps} gaps between buses measured at ${rel.timingPoints} stops.`
          : reliability
            ? 'Not enough recordings of this route for reliability numbers yet.'
            : undefined,
        buses: buses
          .map((b) => {
            const state = tracker.stateAt(b, nowSec - DISPLAY_DELAY_S, nowSec);
            return {
              key: b.key,
              plate: b.plate,
              next: tracker.stopsAhead(b, state.along, 1)?.ahead[0]?.stop.name ?? '',
              speed: `${Math.round(tracker.latest(b).speedMs * 3.6)} km/h`,
              bunched: b.bunched,
            };
          })
          .sort((a, b) => a.plate.localeCompare(b.plate)),
      };
    },
    search: (q) => search.query(q, 12),
    following: () => following,
    viewChanged: (v, _how, fly) => {
      const prev = view;
      view = v;
      previewLine = null;
      if (tour.active && !tourSelecting) {
        const cur = tour.current;
        const same = !!cur && ((v.kind === 'train' && cur.kind === 'train' && cur.id === v.id) || (v.kind === 'bus' && cur.kind === 'bus' && cur.key === v.key));
        if (!same) tour.stop();
      }
      if (!sameView(prev, v)) following = false;
      applyView();
      if (fly) moveTo(v);
      updateCaption();
    },
    follow: (on) => setFollowing(on),
    showOnMap: (v) => {
      panel.setSheet(false);
      moveTo(v);
    },
    rideLine: (id) => {
      if (!trains.some((t) => t.line.id === id)) return;
      panel.setSheet(false);
      following = false;
      tour.start(id);
    },
    preview: (id) => {
      previewLine = id;
      applyDims();
    },
  };
  const panel = new Panel(host);

  // ---------- keyboard ----------

  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    switch (e.key) {
      case '/':
        e.preventDefault();
        panel.focusSearch();
        break;
      case 'Escape':
        if (tour.active) tour.stop();
        else if (controls.layersOpen) controls.toggleLayers(false);
        else if (panel.depth > 1) panel.back();
        else panel.setSheet(false);
        break;
      case 't':
      case 'T':
        tour.toggle();
        break;
      case 'l':
      case 'L':
        controls.cycleMode();
        break;
      case 'f':
      case 'F':
        if (isVehicle(view)) setFollowing(!following);
        break;
    }
  });

  // ---------- data ----------

  const lastHeader: Record<FeedKey, number> = { kl: 0, feeder: 0 };
  tracker.onChange = () => {
    let fresh = false;
    for (const f of FEEDS) {
      if (tracker.status[f].headerTs > lastHeader[f]) {
        lastHeader[f] = tracker.status[f].headerTs;
        fresh = true;
      }
    }
    if (fresh) panel.pulseLive();
  };
  tracker.start();
  loadJson<ReliabilityJson>('reliability.json')
    .then((r) => (reliability = r))
    .catch(() => (reliability = null));

  map.on('load', () => {
    mapReady = true;
    // On phones, keep the attribution folded behind its (i) button until tapped.
    if (phone()) document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
    if (!prefs.buildings) setBuildingsVisible(map, false);
    (map.getSource('rail-lines') as GeoJSONSource).setData(railGeoJson(rail.lines));
    (map.getSource('stations') as GeoJSONSource).setData(stationsGeoJson(stations));
    applyView();
    controls.doneLoading();
    if (!hasView && !reduceMotion) setTimeout(() => map.flyTo({ ...START, offset: freeOffset(), duration: 6500, curve: 1.3 }), 400);
    // ?tour starts the tour on its own, for leaving the map running on a screen.
    if (new URLSearchParams(location.search).has('tour')) setTimeout(() => tour.start(), hasView || reduceMotion ? 3000 : 8000);
    requestAnimationFrame(loop);
  });

  // ---------- animation loop ----------

  let lastFrame = 0;
  let lastUi = 0;
  let lastSlow = 0;
  function loop(ts: number): void {
    requestAnimationFrame(loop);
    if (ts - lastFrame < 15) return; // cap at ~60 fps on high-refresh displays
    const dt = lastFrame ? Math.min(0.1, (ts - lastFrame) / 1000) : 0;
    lastFrame = ts;
    const now = Date.now();
    const nowSec = now / 1000;
    const busTime = nowSec - DISPLAY_DELAY_S;

    trains = activeTrains(rail.lines, klClock(now));
    // The vehicle open in the panel is drawn even when its layer is switched off.
    const pickedTrain = view.kind === 'train' ? view.id : null;
    const pickedBus = view.kind === 'bus' ? view.key : null;
    feedCounts = { kl: 0, feeder: 0 };
    busStates = [];
    for (const bus of tracker.buses.values()) {
      if (!bus.reports.length) continue;
      feedCounts[bus.feed]++;
      if (prefs[bus.feed] || bus.key === pickedBus) busStates.push(tracker.stateAt(bus, busTime, nowSec));
    }

    const focusLine = previewLine ?? (view.kind === 'line' ? view.id : null);
    const focusRoute =
      !previewLine && view.kind === 'route' ? view.key : (rail.lines.find((l) => l.id === focusLine)?.liveRoute ?? null);
    const selected: Selected = pickedTrain ? { kind: 'train', id: pickedTrain } : pickedBus ? { kind: 'bus', key: pickedBus } : null;
    const zoom = map.getZoom();
    const out = scene.build({
      trains: prefs.trains ? trains : trains.filter((t) => t.id === pickedTrain),
      buses: busStates,
      bunches: tracker.bunches,
      tracker,
      nowMs: now,
      busTime,
      zoom,
      mpp: metersPerPixel(zoom, map.getCenter().lat),
      daylight: theme.palette.daylight,
      trails: prefs.trails,
      selected,
      focusLine,
      focusRoute,
    });
    overlay.setProps({ layers: out.layers as never });

    if (tour.active) tour.frame(now, out.selectedPos, out.selectedHeading);
    else if (following && out.selectedPos && now > followEaseUntil && !map.isZooming()) {
      // Glide after the vehicle, keeping it in the middle of the part of the map the panel leaves free.
      const el = map.getContainer();
      const [ox, oy] = freeOffset();
      const pt = map.project(out.selectedPos);
      const dx = pt.x - (el.clientWidth / 2 + ox);
      const dy = pt.y - (el.clientHeight / 2 + oy);
      if (Math.abs(dx) + Math.abs(dy) > 0.5) {
        const c = map.project(map.getCenter());
        const k = Math.min(1, dt * 4);
        map.jumpTo({ center: map.unproject([c.x + dx * k, c.y + dy * k]) });
      }
    }

    if (ts - lastUi > 250) {
      lastUi = ts;
      panel.setClock(now);
      const [text, state] = statusLine(now);
      panel.setStatus(text, state);
      panel.update();
      panel.setDockCounts({ trains: trains.length, kl: feedCounts.kl, feeder: feedCounts.feeder, mix: [] });
      if (ts - lastSlow > 1000) {
        lastSlow = ts;
        updateCaption();
        if (mode === 'auto' && now - themeAtMs > 60_000) refreshTheme();
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  const el = document.getElementById('loading-text');
  if (el) el.textContent = `Could not start: ${err instanceof Error ? err.message : String(err)}`;
});
