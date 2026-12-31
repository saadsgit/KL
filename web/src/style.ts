// Base map style built on OpenFreeMap's free OpenMapTiles vector tiles (no API key needed).
// Every paint property that depends on the time of day is a function of the palette, so the
// same definitions build the initial style and re-colour it later via setPaintProperty.

import type {
  DistributiveOmit,
  ExpressionSpecification,
  LayerSpecification,
  Map as MapLibreMap,
  StyleSpecification,
} from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import type { Palette, Theme } from './theme';

const NAME: ExpressionSpecification = ['coalesce', ['get', 'name:en'], ['get', 'name:latin'], ['get', 'name']];
const FONT_REGULAR = ['Noto Sans Regular'];
const FONT_BOLD = ['Noto Sans Bold'];

type Paint = Record<string, unknown>;
interface LayerDef {
  spec: DistributiveOmit<LayerSpecification, 'paint'>;
  paint: (p: Palette) => Paint;
}

const zoomed = (stops: [number, number][], base = 1.5): ExpressionSpecification =>
  ['interpolate', ['exponential', base], ['zoom'], ...stops.flat()] as unknown as ExpressionSpecification;

const DIMMED: ExpressionSpecification = ['boolean', ['feature-state', 'dim'], false];
const INTERCHANGE: ExpressionSpecification = ['boolean', ['get', 'interchange'], false];
/** The station open in the panel. */
const PICKED: ExpressionSpecification = ['boolean', ['feature-state', 'picked'], false];

const roadLayer = (id: string, classes: string[], minzoom: number, color: (p: Palette) => string, width: [number, number][]): LayerDef => ({
  spec: {
    id,
    type: 'line',
    source: 'omt',
    'source-layer': 'transportation',
    minzoom,
    filter: ['in', ['get', 'class'], ['literal', classes]],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  },
  paint: (p) => ({ 'line-color': color(p), 'line-width': zoomed(width) }),
});

const BASE_LAYERS: LayerDef[] = [
  { spec: { id: 'background', type: 'background' }, paint: (p) => ({ 'background-color': p.land }) },
  {
    spec: {
      id: 'landcover',
      type: 'fill',
      source: 'omt',
      'source-layer': 'landcover',
      filter: ['in', ['get', 'class'], ['literal', ['wood', 'grass', 'farmland']]],
    },
    paint: (p) => ({ 'fill-color': p.park, 'fill-opacity': 0.5 }),
  },
  {
    spec: { id: 'park', type: 'fill', source: 'omt', 'source-layer': 'park' },
    paint: (p) => ({ 'fill-color': p.park, 'fill-opacity': 0.85 }),
  },
  {
    spec: { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water' },
    paint: (p) => ({ 'fill-color': p.water }),
  },
  {
    spec: { id: 'waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', minzoom: 11 },
    paint: (p) => ({ 'line-color': p.water, 'line-width': zoomed([[11, 0.5], [16, 3]]) }),
  },
  roadLayer('road-minor', ['minor', 'service', 'track'], 12, (p) => p.roadMinor, [[12, 0.4], [16, 5], [19, 22]]),
  roadLayer('road-mid', ['secondary', 'tertiary'], 9, (p) => p.roadMid, [[9, 0.4], [16, 8], [19, 30]]),
  roadLayer('road-major', ['primary', 'trunk'], 7, (p) => p.roadMajor, [[7, 0.5], [16, 11], [19, 38]]),
  roadLayer('road-motorway', ['motorway'], 5, (p) => p.roadMotorway, [[5, 0.5], [16, 13], [19, 42]]),
  {
    // Street lights seen from the air: a soft warm haze over the big roads at night.
    spec: {
      id: 'road-glow',
      type: 'line',
      source: 'omt',
      'source-layer': 'transportation',
      minzoom: 8,
      filter: ['in', ['get', 'class'], ['literal', ['motorway', 'trunk', 'primary']]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    },
    paint: (p) => ({
      'line-color': p.roadGlow,
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 8, p.roadGlowOpacity * 1.4, 15, p.roadGlowOpacity],
      'line-width': zoomed([[8, 2], [14, 9], [18, 40]]),
      'line-blur': zoomed([[8, 2], [14, 7], [18, 26]]),
    }),
  },
  {
    spec: {
      id: 'osm-rail',
      type: 'line',
      source: 'omt',
      'source-layer': 'transportation',
      minzoom: 10,
      filter: ['all', ['in', ['get', 'class'], ['literal', ['rail', 'transit']]], ['!=', ['get', 'brunnel'], 'tunnel']],
    },
    paint: (p) => ({ 'line-color': p.osmRail, 'line-width': zoomed([[10, 0.5], [16, 2]]) }),
  },
];

// Transit layers drawn under the buildings so tall towers hide them correctly in 3D.
const TRANSIT_GROUND_LAYERS: LayerDef[] = [
  {
    spec: { id: 'route-casing', type: 'line', source: 'selected-route', layout: { 'line-cap': 'round', 'line-join': 'round' } },
    paint: (p) => ({ 'line-color': p.casing, 'line-width': zoomed([[10, 4], [16, 12], [19, 26]]), 'line-opacity': 0.9 }),
  },
  {
    spec: { id: 'route-line', type: 'line', source: 'selected-route', layout: { 'line-cap': 'round', 'line-join': 'round' } },
    paint: () => ({ 'line-color': ['get', 'color'], 'line-width': zoomed([[10, 2], [16, 7], [19, 18]]) }),
  },
  {
    spec: { id: 'rail-glow', type: 'line', source: 'rail-lines', layout: { 'line-cap': 'round', 'line-join': 'round' } },
    paint: (p) => ({
      'line-color': ['get', 'color'],
      'line-width': zoomed([[9, 6], [13, 14], [16, 26], [19, 60]]),
      'line-blur': zoomed([[9, 4], [13, 10], [16, 18], [19, 40]]),
      'line-opacity': ['case', DIMMED, p.railGlowOpacity * 0.15, p.railGlowOpacity],
    }),
  },
  {
    spec: { id: 'rail-casing', type: 'line', source: 'rail-lines', layout: { 'line-cap': 'round', 'line-join': 'round' } },
    paint: (p) => ({
      'line-color': p.casing,
      'line-width': zoomed([[9, 3], [13, 6.5], [16, 12], [19, 26]]),
      'line-opacity': ['case', DIMMED, 0.3, 1],
    }),
  },
  {
    spec: { id: 'rail-line', type: 'line', source: 'rail-lines', layout: { 'line-cap': 'round', 'line-join': 'round' } },
    paint: () => ({
      'line-color': ['get', 'color'],
      'line-width': zoomed([[9, 1.6], [13, 3.6], [16, 7], [19, 18]]),
      'line-opacity': ['case', DIMMED, 0.2, 1],
    }),
  },
  {
    spec: { id: 'route-stops', type: 'circle', source: 'selected-stops', minzoom: 12 },
    paint: (p) => ({
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 1.8, 16, 4.5],
      'circle-color': p.stationFill,
      'circle-stroke-color': ['get', 'color'],
      'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 12, 1, 16, 2],
    }),
  },
  {
    // A soft halo in the line colour around the station open in the panel.
    spec: { id: 'station-halo', type: 'circle', source: 'stations', minzoom: 10 },
    paint: (p) => ({
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 10, 13, 18, 16, 34],
      'circle-color': ['get', 'color'],
      'circle-blur': 0.7,
      'circle-opacity': ['case', PICKED, p.daylight > 0.55 ? 0.45 : 0.7, 0],
    }),
  },
  {
    spec: { id: 'station-circle', type: 'circle', source: 'stations', minzoom: 10 },
    paint: (p) => ({
      // Interchanges are drawn larger, with a neutral ring; the station open in the panel larger still.
      'circle-radius': [
        'interpolate',
        ['linear'],
        ['zoom'],
        10,
        ['case', PICKED, 4.5, INTERCHANGE, 3, 1.8],
        13,
        ['case', PICKED, 7.5, INTERCHANGE, 5.5, 3.5],
        16,
        ['case', PICKED, 12, INTERCHANGE, 9, 7],
      ],
      'circle-color': p.stationFill,
      'circle-stroke-color': ['case', INTERCHANGE, p.label, ['get', 'color']],
      'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 10, ['case', PICKED, 2, 1], 13, ['case', PICKED, 3, 2], 16, ['case', PICKED, 4, 3]],
      'circle-opacity': ['case', DIMMED, 0.35, 1],
      'circle-stroke-opacity': ['case', DIMMED, 0.35, 1],
    }),
  },
];

// Some OSM buildings have no height at all; treat them as single-storey.
const HEIGHT: ExpressionSpecification = ['coalesce', ['get', 'render_height'], 5];

const BUILDINGS: LayerDef = {
  spec: {
    id: 'buildings',
    type: 'fill-extrusion',
    source: 'omt',
    'source-layer': 'building',
    minzoom: 13,
    filter: ['!=', ['get', 'hide_3d'], true],
  },
  paint: (p) => ({
    'fill-extrusion-color': ['interpolate', ['linear'], HEIGHT, 0, p.building, 40, p.buildingMid, 180, p.buildingTall],
    'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 13, 0, 14.2, HEIGHT],
    'fill-extrusion-base': ['interpolate', ['linear'], ['zoom'], 13, 0, 14.2, ['coalesce', ['get', 'render_min_height'], 0]],
    'fill-extrusion-opacity': 0.94,
  }),
};

const LABEL_LAYERS: LayerDef[] = [
  {
    spec: {
      id: 'road-label',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'transportation_name',
      minzoom: 14.5,
      filter: ['in', ['get', 'class'], ['literal', ['motorway', 'trunk', 'primary', 'secondary', 'tertiary']]],
      layout: {
        'symbol-placement': 'line',
        'text-field': NAME,
        'text-font': FONT_REGULAR,
        'text-size': ['interpolate', ['linear'], ['zoom'], 14.5, 10, 18, 13],
        'text-max-angle': 30,
      },
    },
    paint: (p) => ({ 'text-color': p.roadLabel, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.2 }),
  },
  {
    spec: {
      id: 'place-minor',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'place',
      minzoom: 12.5,
      filter: ['in', ['get', 'class'], ['literal', ['suburb', 'neighbourhood', 'quarter']]],
      layout: {
        'text-field': NAME,
        'text-font': FONT_REGULAR,
        'text-size': ['interpolate', ['linear'], ['zoom'], 12.5, 9.5, 16, 12],
        'text-letter-spacing': 0.12,
        'text-transform': 'uppercase',
        'text-max-width': 8,
      },
    },
    paint: (p) => ({ 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.4, 'text-opacity': 0.55 }),
  },
  {
    spec: {
      id: 'place-major',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'place',
      maxzoom: 13,
      filter: ['in', ['get', 'class'], ['literal', ['city', 'town']]],
      layout: {
        'text-field': NAME,
        'text-font': FONT_BOLD,
        'text-size': ['interpolate', ['linear'], ['zoom'], 6, 12, 12, 16],
        'text-letter-spacing': 0.04,
        'text-max-width': 8,
      },
    },
    paint: (p) => ({ 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.6, 'text-opacity': 0.8 }),
  },
  {
    spec: {
      id: 'route-stop-label',
      type: 'symbol',
      source: 'selected-stops',
      minzoom: 15,
      layout: {
        'text-field': ['get', 'name'],
        'text-font': FONT_REGULAR,
        'text-size': 11,
        'text-offset': [0, 0.9],
        'text-anchor': 'top',
        'text-max-width': 9,
      },
    },
    paint: (p) => ({ 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.4 }),
  },
  {
    spec: {
      id: 'station-label',
      type: 'symbol',
      source: 'stations',
      minzoom: 12.5,
      layout: {
        'text-field': ['get', 'name'],
        'text-font': FONT_BOLD,
        'text-size': ['interpolate', ['linear'], ['zoom'], 12.5, 10, 16, 13],
        'text-offset': [0, 0.9],
        'text-anchor': 'top',
        'text-max-width': 8,
        'text-padding': 4,
        'symbol-sort-key': ['case', INTERCHANGE, 0, 1],
      },
    },
    paint: (p) => ({
      'text-color': p.label,
      'text-halo-color': p.labelHalo,
      'text-halo-width': 1.6,
      'text-opacity': ['case', DIMMED, 0.35, 1],
    }),
  },
];

const ALL_LAYERS: LayerDef[] = [...BASE_LAYERS, ...TRANSIT_GROUND_LAYERS, BUILDINGS, ...LABEL_LAYERS];

/** deck.gl vehicles are inserted just above the buildings so towers can hide them. */
export const VEHICLES_BEFORE_LAYER = 'road-label';

const empty = (): FeatureCollection => ({ type: 'FeatureCollection', features: [] });

function skyFor(t: Theme) {
  return {
    'sky-color': t.palette.sky,
    'horizon-color': t.palette.horizon,
    'fog-color': t.palette.fog,
    'sky-horizon-blend': 0.6,
    'horizon-fog-blend': 0.7,
    'fog-ground-blend': 0.4,
    'atmosphere-blend': 0,
  };
}

function lightFor(t: Theme) {
  return {
    anchor: 'map' as const,
    color: t.palette.mapLight,
    intensity: t.palette.mapLightIntensity,
    position: [1.4, t.light.azimuth, 90 - t.light.altitude] as [number, number, number],
  };
}

export function buildStyle(theme: Theme): StyleSpecification {
  return {
    version: 8,
    name: 'KL Transit 3D',
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
      'rail-lines': { type: 'geojson', data: empty() },
      stations: { type: 'geojson', data: empty() },
      'selected-route': { type: 'geojson', data: empty() },
      'selected-stops': { type: 'geojson', data: empty() },
    },
    sky: skyFor(theme),
    light: lightFor(theme),
    layers: ALL_LAYERS.map((l) => ({ ...l.spec, paint: l.paint(theme.palette) }) as LayerSpecification),
  };
}

export function applyTheme(map: MapLibreMap, theme: Theme): void {
  for (const l of ALL_LAYERS) {
    if (!map.getLayer(l.spec.id)) continue;
    for (const [prop, value] of Object.entries(l.paint(theme.palette))) {
      map.setPaintProperty(
        l.spec.id,
        prop as Parameters<MapLibreMap['setPaintProperty']>[1],
        value as Parameters<MapLibreMap['setPaintProperty']>[2],
      );
    }
  }
  map.setSky(skyFor(theme));
  map.setLight(lightFor(theme));
}

export function setBuildingsVisible(map: MapLibreMap, visible: boolean): void {
  if (map.getLayer('buildings')) map.setLayoutProperty('buildings', 'visibility', visible ? 'visible' : 'none');
}
