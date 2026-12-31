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
} from 'maplibre-gl';
// MapLibre 6 finds its worker relative to its own module URL, which a bundler rewrites,
// so point it at the copy Vite emits.
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

import { BUNCH_M, BusNetwork, BusTracker, DISPLAY_DELAY_S, type Bunch, type BusRoute, type BusShape, type BusState } from './buses';
import type { LngLat } from './geo';
import { activeTrains, buildRail, headwayNow, stopsAhead, terminusArrival, type RailLine, type Train } from './rail';
import { applyTheme, buildStyle, setBuildingsVisible } from './style';
import { themeAt, type LightMode, type Theme } from './theme';
import { formatAgo, formatDistance, formatMinutes, formatSecOfDay, klClock } from './time';
import { Tour, type TourTarget } from './tour';
import type { BusJson, FeedKey, RailJson, ReliabilityJson, ReliabilityRoute } from './types';
import { badge, DEFAULT_PREFS, routeBadge, Ui, type BusSummary, type CardBody, type LineRow, type Prefs } from './ui';
import { BUS_COLORS, lightingFor, metersPerPixel, VehicleScene, type Selected, type VehicleInstance } from './vehicles';

setWorkerUrl(maplibreWorkerUrl);

const START = { center: [101.6965, 3.1445] as LngLat, zoom: 13.7, pitch: 62, bearing: -28 };
// First visits fly in from high above the Klang Valley.
const INTRO = { center: [101.655, 3.1] as LngLat, zoom: 11.2, pitch: 15, bearing: -100 };
// The tour keeps to central Kuala Lumpur, where the skyline is.
const CENTRAL: [LngLat, LngLat] = [
  [101.62, 3.07],
  [101.76, 3.2],
];
const MODE_KEY = 'kl3d.lightMode';
const PREFS_KEY = 'kl3d.prefs';

type Selection = { kind: 'train'; id: string } | { kind: 'bus'; key: string } | { kind: 'route'; key: string } | null;

async function loadJson<T>(name: string): Promise<T> {
  const res = await fetch(`${import.meta.env.BASE_URL}data/${name}`, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

const cssRgb = (c: readonly number[]) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
const fmtMin = (m: number) => (m < 10 ? m.toFixed(1).replace(/\.0$/, '') : String(Math.round(m)));
const inside = (p: LngLat) => p[0] > CENTRAL[0][0] && p[0] < CENTRAL[1][0] && p[1] > CENTRAL[0][1] && p[1] < CENTRAL[1][1];

function loadPrefs(): Prefs {
  try {
    return { ...DEFAULT_PREFS, ...(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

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
    const m = merged.find((x) => x.name === s.name && Math.abs(x.lon - s.lon) < 0.0015 && Math.abs(x.lat - s.lat) < 0.0015);
    if (m) s.lines.forEach((l) => m.lines.add(l));
    else merged.push({ name: s.name, lon: s.lon, lat: s.lat, lines: new Set(s.lines) });
  }
  return {
    type: 'FeatureCollection',
    features: merged.map((s) => ({
      type: 'Feature',
      properties: { name: s.name, color: colorOf.get([...s.lines][0]) ?? '#94a3b8', interchange: s.lines.size > 1 },
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    })),
  };
}

async function main(): Promise<void> {
  const [railJson, busJson] = await Promise.all([loadJson<RailJson>('rail.json'), loadJson<BusJson>('bus.json')]);
  const rail = buildRail(railJson);
  const net = new BusNetwork(busJson);
  const tracker = new BusTracker(net);
  const scene = new VehicleScene();

  const saved = localStorage.getItem(MODE_KEY);
  let mode: LightMode = saved === 'day' || saved === 'night' ? saved : 'auto';
  let prefs = loadPrefs();
  let theme: Theme = themeAt(mode, Date.now());
  let themeAtMs = Date.now();
  let selection: Selection = null;
  let following = false;
  let followEaseUntil = 0;
  let focusLine: string | null = null;
  let trains: Train[] = [];
  let busStates: BusState[] = [];
  let routeRel: ReliabilityRoute | null = null;

  const ui = new Ui(
    {
      onPrefs: (p) => {
        prefs = p;
        localStorage.setItem(PREFS_KEY, JSON.stringify(p));
        setBuildingsVisible(map, p.buildings);
      },
      onMode: (m) => {
        mode = m;
        localStorage.setItem(MODE_KEY, m);
        refreshTheme();
      },
      onLine: (id) => focusOnLine(id),
      onBunch: (b) => showBunch(b),
      onReliabilityRow: (r) => {
        tour.stop();
        select({ kind: 'route', key: r.key }, r);
      },
      onTour: () => tour.toggle(),
    },
    mode,
    prefs,
  );
  ui.setTheme(theme.palette.daylight > 0.55, theme.palette);
  ui.setLines(rail.lines);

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

  const overlay = new MapLibreOverlay({
    interleaved: true,
    layers: [],
    effects: [lightingFor(theme)],
    pickingRadius: 8,
    onHover: (info: PickingInfo) => {
      const o = info.picked ? (info.object as VehicleInstance | undefined) : undefined;
      map.getCanvas().style.cursor = o ? 'pointer' : '';
      if (!o) return ui.hideTooltip();
      if (o.kind === 'train') {
        const t = trains.find((x) => x.id === o.id);
        if (t) ui.showTooltip(info.x, info.y, badge(t.line.badge, t.line.hex, t.line.ink), t.line.name, `to ${t.pattern.to}`);
      } else {
        const bus = tracker.buses.get(o.id);
        if (bus) ui.showTooltip(info.x, info.y, routeBadge(bus.route?.short ?? (bus.routeId || '?'), bus.feed), bus.route?.long ?? net.feeds[bus.feed].name, bus.plate);
      }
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
  // The tour frames vehicles with map padding; make sure none is left once it ends, even if a
  // drag interrupted the easing back.
  map.on('moveend', () => {
    const p = map.getPadding();
    if (!tour.active && (p.top || p.bottom || p.left || p.right)) {
      map.easeTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 400 });
    }
  });
  // Any touch on the map hands the camera back to the user.
  for (const type of ['pointerdown', 'wheel', 'touchstart']) {
    map.getCanvasContainer().addEventListener(type, () => tour.stop(), { passive: true });
  }

  const tour = new Tour(map, {
    pick: (kind, avoid) => pickTourTarget(kind, avoid),
    select: (t) => {
      if (focusLine) focusOnLine(null);
      select(t.kind === 'train' ? { kind: 'train', id: t.id } : { kind: 'bus', key: t.key });
      updatePill();
    },
    onChange: (on) => {
      ui.setTour(on);
      if (on) {
        following = false;
        ui.toggleSheet(false);
      }
      ui.setCardAction('follow', on || following);
      updatePill();
    },
    // Chase framing: the vehicle sits low on screen with the track ahead visible above it. On
    // phones the card covers the bottom half, so the vehicle goes in the top half instead.
    framing: () =>
      window.innerWidth <= 760
        ? { top: 0, bottom: Math.round(window.innerHeight * 0.45), left: 0, right: 0 }
        : { top: Math.round(window.innerHeight * 0.3), bottom: 0, left: 0, right: 0 },
  });

  function pickTourTarget(kind: TourTarget['kind'], avoid: Set<string>): TourTarget | null {
    if (kind === 'train') {
      if (!prefs.trains) return null;
      // A moving train with at least five minutes left to run, so the shot doesn't end at a terminus.
      const options = trains.filter(
        (t) => !avoid.has(t.id) && !t.dwelling && t.speed > 5 && t.pattern.total - t.tau > 300 && inside(t.pattern.path.pointAt(t.d)),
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

  // ---------- theme ----------

  function refreshTheme(): void {
    theme = themeAt(mode, Date.now());
    themeAtMs = Date.now();
    applyTheme(map, theme);
    overlay.setProps({ effects: [lightingFor(theme)] });
    ui.setTheme(theme.palette.daylight > 0.55, theme.palette);
    ui.setMode(mode);
  }

  // ---------- selection ----------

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
    (map.getSource('selected-route') as GeoJSONSource | undefined)?.setData(empty);
    (map.getSource('selected-stops') as GeoJSONSource | undefined)?.setData(empty);
  }

  function dimLines(keep: string | null): void {
    rail.lines.forEach((l, i) => map.setFeatureState({ source: 'rail-lines', id: i }, { dim: keep !== null && l.id !== keep }));
  }

  function padding(): { top: number; bottom: number; left: number; right: number } {
    const wide = window.innerWidth > 900;
    const sheet = ui.sheetOpen && wide ? 400 : 0;
    return wide ? { top: 110, bottom: 110, left: 120, right: 80 + sheet } : { top: 150, bottom: 120, left: 24, right: 24 };
  }

  function focusOnLine(lineId: string | null): void {
    focusLine = lineId;
    ui.setLineActive(lineId);
    dimLines(lineId);
    updatePill();
    const line = rail.lines.find((l) => l.id === lineId);
    if (!line) return;
    tour.stop();
    setFollowing(false);
    const [sw, ne] = line.patterns[0].path.bounds();
    map.fitBounds(new LngLatBounds(sw, ne), { padding: padding(), pitch: 50, bearing: map.getBearing(), duration: 1600 });
  }

  function showBunch(b: Bunch): void {
    tour.stop();
    select({ kind: 'bus', key: b.buses[b.buses.length - 1].key });
    map.flyTo({ center: b.pos, zoom: Math.max(map.getZoom(), 16.2), pitch: 60, duration: 1800 });
    if (window.innerWidth <= 760) ui.toggleSheet(false);
  }

  function setFollowing(on: boolean): void {
    if (on) tour.stop();
    following = on;
    ui.setCardAction('follow', on);
    if (on) {
      const p = selectedPosition();
      if (p) map.easeTo({ center: p, zoom: Math.max(map.getZoom(), 15.8), pitch: 64, duration: 1000 });
      followEaseUntil = Date.now() + 1050;
    }
  }

  function select(sel: Selection, rel?: ReliabilityRoute): void {
    selection = sel;
    following = false;
    routeRel = null;
    clearShapes();
    dimLines(focusLine);
    if (!sel) {
      ui.closeCard();
      return;
    }
    const follow = {
      id: 'follow',
      label: 'Follow',
      icon: 'follow' as const,
      pressed: tour.active,
      onClick: () => setFollowing(!following),
    };
    if (sel.kind === 'train') {
      const t = trains.find((x) => x.id === sel.id);
      if (!t) return select(null);
      dimLines(t.line.id);
      ui.openCard({
        badge: badge(t.line.badge, t.line.hex, t.line.ink, 'lg glow'),
        title: t.line.name,
        subtitle: `To ${t.pattern.to}`,
        tag: { text: 'Timetable estimate', live: false },
        actions: [follow, { id: 'line', label: 'Whole line', icon: 'route', onClick: () => focusOnLine(t.line.id) }],
        onClose: () => select(null),
      });
    } else if (sel.kind === 'bus') {
      const bus = tracker.buses.get(sel.key);
      if (!bus) return select(null);
      if (bus.shape) showShapes([bus.shape], bus.feed);
      ui.openCard({
        badge: routeBadge(bus.route?.short ?? (bus.routeId || '?'), bus.feed, 'lg'),
        title: bus.route?.long || net.feeds[bus.feed].name,
        subtitle: `${net.feeds[bus.feed].name} · ${bus.plate}`,
        tag: { text: 'Live GPS', live: true },
        actions: [follow],
        onClose: () => select(null),
      });
    } else {
      const route = net.routes.get(sel.key);
      if (!route) return select(null);
      routeRel = rel ?? null;
      showShapes(route.shapes, route.feed);
      fitShapes(route);
      ui.openCard({
        badge: routeBadge(route.short, route.feed, 'lg'),
        title: route.long,
        subtitle: net.feeds[route.feed].name,
        tag: { text: 'Reliability', live: false },
        actions: [],
        onClose: () => select(null),
      });
    }
    updateCard(Date.now());
  }

  function fitShapes(route: BusRoute): void {
    const b = new LngLatBounds();
    for (const s of route.shapes) for (const c of s.path.coords) b.extend(c);
    if (!b.isEmpty()) map.fitBounds(b, { padding: { ...padding(), left: window.innerWidth > 900 ? 400 : 24 }, pitch: 45, duration: 1500 });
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
    let body: CardBody;
    if (selection.kind === 'train') {
      const id = selection.id;
      const t = trains.find((x) => x.id === id);
      if (!t) return select(null);
      const { prev, ahead, progress } = stopsAhead(t, 4);
      const w = (t.pattern.service[t.service] ?? []).find(([s, e]) => t.dep >= s && t.dep < e);
      body = {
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
        note: "Placed from the timetable: Prasarana doesn't publish live train positions yet.",
      };
    } else if (selection.kind === 'bus') {
      const key = selection.key;
      const bus = tracker.buses.get(key);
      if (!bus) return select(null);
      const state = busStates.find((s) => s.bus.key === key);
      const latest = tracker.latest(bus);
      const sa = tracker.stopsAhead(bus, state?.along ?? null, 3);
      const hw = bus.shape ? tracker.scheduledHeadwayMin(bus.shape, nowMs) : 0;
      body = {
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
        warn: bus.bunched ? `Bunched: another bus on this route is less than ${BUNCH_M} m away.` : undefined,
        note: `Shown ${DISPLAY_DELAY_S} s behind live GPS, so it glides between updates.`,
      };
    } else {
      const route = net.routes.get(selection.key);
      if (!route) return;
      const live = [...tracker.buses.values()].filter((b) => b.route === route).length;
      const r = routeRel;
      const signed = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${fmtMin(Math.abs(v))} min`;
      body = {
        stats: [
          ['On the road', String(live)],
          ['Due every', r ? `${fmtMin(r.promisedMin)} min` : '–'],
          ['Recorded', r ? `${fmtMin(r.actualMin)} min` : '–'],
          ['Extra wait', r ? signed(r.ewtMin) : '–'],
          ['Bunched', r ? `${Math.round(r.bunchedPct)}%` : '–'],
          ['Gaps', r ? String(r.gaps) : '–'],
        ],
        note: r ? `${r.gaps} gaps between buses measured at ${r.timingPoints} stops.` : undefined,
      };
    }
    ui.updateCard(body);
  }

  // ---------- top pill ----------

  function lineDetail(line: RailLine, clock = klClock(Date.now())): string {
    const hw = headwayNow(line, clock);
    if (line.liveRoute) {
      const n = [...tracker.buses.values()].filter((b) => b.route?.key === line.liveRoute).length;
      return `${n} live buses${hw ? ` · every ${fmtMin(hw)} min` : ''}`;
    }
    const n = trains.filter((t) => t.line === line).length;
    return n ? `${n} trains · every ${fmtMin(hw)} min` : 'Not running now';
  }

  function updatePill(): void {
    if (tour.active) {
      let lead: HTMLElement | undefined;
      let detail = 'finding a vehicle…';
      if (selection?.kind === 'train') {
        const id = selection.id;
        const t = trains.find((x) => x.id === id);
        if (t) {
          lead = badge(t.line.badge, t.line.hex, t.line.ink);
          detail = `${t.line.name} to ${t.pattern.to}`;
        }
      } else if (selection?.kind === 'bus') {
        const bus = tracker.buses.get(selection.key);
        if (bus) {
          lead = routeBadge(bus.route?.short ?? '?', bus.feed);
          detail = bus.route?.long ?? net.feeds[bus.feed].name;
        }
      }
      ui.showPill({ rec: true, lead, title: 'Tour', detail, onClose: () => tour.stop() });
    } else if (focusLine) {
      const line = rail.lines.find((l) => l.id === focusLine);
      if (!line) return ui.showPill(null);
      ui.showPill({ lead: badge(line.badge, line.hex, line.ink), title: line.name, detail: lineDetail(line), onClose: () => focusOnLine(null) });
    } else ui.showPill(null);
  }

  // ---------- keyboard ----------

  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.target instanceof HTMLInputElement) return;
    switch (e.key.toLowerCase()) {
      case 'escape':
        if (tour.active) tour.stop();
        else if (!document.getElementById('layers')!.hidden) ui.toggleLayers(false);
        else if (ui.sheetOpen) ui.toggleSheet(false);
        else if (selection) select(null);
        else if (focusLine) focusOnLine(null);
        break;
      case 't':
        tour.toggle();
        break;
      case 'l':
        ui.cycleMode();
        break;
      case 'i':
        ui.toggleSheet();
        break;
      case 'f':
        if (selection && selection.kind !== 'route') setFollowing(!following);
        break;
    }
  });

  // ---------- data ----------

  const lastHeader: Record<FeedKey, number> = { kl: 0, feeder: 0 };
  tracker.onChange = () => {
    ui.setBunches(tracker.bunches);
    let fresh = false;
    for (const f of ['kl', 'feeder'] as FeedKey[]) {
      if (tracker.status[f].headerTs > lastHeader[f]) {
        lastHeader[f] = tracker.status[f].headerTs;
        fresh = true;
      }
    }
    if (fresh) ui.pulseLive();
  };
  tracker.start();
  loadJson<ReliabilityJson>('reliability.json')
    .then((r) => ui.setReliability(r))
    .catch(() => ui.setReliability(null));

  map.on('load', () => {
    // On phones, keep the attribution folded behind its (i) button until tapped.
    if (window.innerWidth <= 760) document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
    if (!prefs.buildings) setBuildingsVisible(map, false);
    (map.getSource('rail-lines') as GeoJSONSource).setData(railGeoJson(rail.lines));
    (map.getSource('stations') as GeoJSONSource).setData(stationsGeoJson(rail));
    ui.doneLoading();
    if (!hasView && !reduceMotion) setTimeout(() => map.flyTo({ ...START, duration: 6500, curve: 1.3 }), 400);
    // ?tour starts the tour on its own, for leaving the map running on a screen.
    if (new URLSearchParams(location.search).has('tour')) setTimeout(() => tour.start(), hasView || reduceMotion ? 3000 : 8000);
    requestAnimationFrame(frame);
  });

  // ---------- animation loop ----------

  let lastFrame = 0;
  let lastUi = 0;
  let lastSlow = 0;
  function frame(ts: number): void {
    requestAnimationFrame(frame);
    if (ts - lastFrame < 15) return; // cap at ~60 fps on high-refresh displays
    const dt = lastFrame ? Math.min(0.1, (ts - lastFrame) / 1000) : 0;
    lastFrame = ts;
    const now = Date.now();
    const clock = klClock(now);
    const nowSec = now / 1000;
    const busTime = nowSec - DISPLAY_DELAY_S;

    trains = activeTrains(rail.lines, clock);
    const counts: Record<FeedKey, number> = { kl: 0, feeder: 0 };
    busStates = [];
    for (const bus of tracker.buses.values()) {
      if (!bus.reports.length) continue;
      counts[bus.feed]++;
      if (prefs[bus.feed]) busStates.push(tracker.stateAt(bus, busTime, nowSec));
    }

    const zoom = map.getZoom();
    const selected: Selected =
      selection?.kind === 'train' ? { kind: 'train', id: selection.id } : selection?.kind === 'bus' ? { kind: 'bus', key: selection.key } : null;
    const out = scene.build({
      trains: prefs.trains ? trains : [],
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
      focusRoute: rail.lines.find((l) => l.id === focusLine)?.liveRoute ?? null,
    });
    overlay.setProps({ layers: out.layers as never });

    if (tour.active) tour.frame(now, out.selectedPos, out.selectedHeading);
    else if (following && out.selectedPos && now > followEaseUntil && !map.isZooming()) {
      // Glide after the vehicle instead of snapping to it.
      const c = map.getCenter();
      const k = Math.min(1, dt * 4);
      map.jumpTo({ center: [c.lng + (out.selectedPos[0] - c.lng) * k, c.lat + (out.selectedPos[1] - c.lat) * k] });
    }

    if (ts - lastUi > 250) {
      lastUi = ts;
      ui.setClock(now);
      ui.setStatus(tracker.status, now);
      updateCard(now);
      const byLine = new Map<RailLine, number>();
      for (const t of trains) byLine.set(t.line, (byLine.get(t.line) ?? 0) + 1);
      const routeCounts = new Map<string, number>();
      for (const b of tracker.buses.values()) if (b.route) routeCounts.set(b.route.key, (routeCounts.get(b.route.key) ?? 0) + 1);
      const rows: LineRow[] = rail.lines.map((line) => ({
        line,
        trains: byLine.get(line) ?? 0,
        headway: headwayNow(line, clock),
        liveBuses: line.liveRoute ? (routeCounts.get(line.liveRoute) ?? 0) : undefined,
      }));
      ui.setCounts(
        trains.length,
        counts.kl,
        counts.feeder,
        rows.map((r) => ({ color: r.line.hex, count: r.liveBuses ?? r.trains })),
      );
      if (ts - lastSlow > 1000) {
        lastSlow = ts;
        const buses: BusSummary[] = (['kl', 'feeder'] as FeedKey[]).map((feed) => {
          const routes = new Set<string>();
          for (const b of tracker.buses.values()) if (b.feed === feed && b.route) routes.add(b.route.key);
          return { feed, name: net.feeds[feed].name, buses: counts[feed], routes: routes.size };
        });
        ui.setLineStats(rows, buses);
        updatePill();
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
