// Time-of-day theme: map colours, sky and lights follow the real sun over Kuala Lumpur.

import { getSunPosition } from '@math.gl/sun';
import type { RGB } from './types';

export type LightMode = 'auto' | 'day' | 'night';

export interface Palette {
  land: string;
  park: string;
  water: string;
  roadMinor: string;
  roadMid: string;
  roadMajor: string;
  roadMotorway: string;
  osmRail: string;
  building: string;
  buildingMid: string;
  buildingTall: string;
  label: string;
  labelHalo: string;
  roadLabel: string;
  casing: string;
  stationFill: string;
  sky: string;
  horizon: string;
  fog: string;
  mapLight: string;
  mapLightIntensity: number;
  ambient: string;
  ambientIntensity: number;
  sun: string;
  sunIntensity: number;
  /** 0 = night, 1 = full daylight. Used for the UI theme and vehicle brightness. */
  daylight: number;
}

const NIGHT: Palette = {
  land: '#0d121d',
  park: '#0f1c1c',
  water: '#0a1a2c',
  roadMinor: '#182031',
  roadMid: '#1f293d',
  roadMajor: '#27334b',
  roadMotorway: '#303d5a',
  osmRail: '#283044',
  building: '#1e293e',
  buildingMid: '#27344d',
  buildingTall: '#33466b',
  label: '#8b9cba',
  labelHalo: '#0b0f19',
  roadLabel: '#5d6d8a',
  casing: '#0b0f19',
  stationFill: '#e8edf7',
  sky: '#03060f',
  horizon: '#1a2644',
  fog: '#0d1322',
  mapLight: '#a9b8ff',
  mapLightIntensity: 0.38,
  ambient: '#b4bfff',
  ambientIntensity: 1.35,
  sun: '#c8d2ff',
  sunIntensity: 0.6,
  daylight: 0,
};

const DUSK: Palette = {
  land: '#2a2d44',
  park: '#29393c',
  water: '#2b3d60',
  roadMinor: '#3a3d58',
  roadMid: '#464967',
  roadMajor: '#5d5774',
  roadMotorway: '#7c6376',
  osmRail: '#494c68',
  building: '#4a4f70',
  buildingMid: '#565b7e',
  buildingTall: '#656b8f',
  label: '#f2e6dc',
  labelHalo: '#2a2d44',
  roadLabel: '#b9abb6',
  casing: '#2a2d44',
  stationFill: '#fff4e8',
  sky: '#3a4a8c',
  horizon: '#f5a36b',
  fog: '#7b5e78',
  mapLight: '#ffc9a3',
  mapLightIntensity: 0.42,
  ambient: '#ffdccc',
  ambientIntensity: 1.05,
  sun: '#ffb27a',
  sunIntensity: 1.2,
  daylight: 0.4,
};

const GOLDEN: Palette = {
  land: '#efe6dd',
  park: '#d9e2c6',
  water: '#a9c3df',
  roadMinor: '#fffaf3',
  roadMid: '#fff3e4',
  roadMajor: '#fcdcae',
  roadMotorway: '#f6bd82',
  osmRail: '#cdc3bd',
  building: '#efe3d8',
  buildingMid: '#e6d7cb',
  buildingTall: '#d9c6b9',
  label: '#4a3f45',
  labelHalo: '#fff8f0',
  roadLabel: '#8a7b78',
  casing: '#fff8f0',
  stationFill: '#ffffff',
  sky: '#8aa6dc',
  horizon: '#ffc890',
  fog: '#f4ddc8',
  mapLight: '#ffcf9f',
  mapLightIntensity: 0.5,
  ambient: '#ffe3cc',
  ambientIntensity: 0.95,
  sun: '#ffb47a',
  sunIntensity: 1.4,
  daylight: 0.85,
};

const DAY: Palette = {
  land: '#eceff3',
  park: '#d5e7d1',
  water: '#a6cae6',
  roadMinor: '#ffffff',
  roadMid: '#fcfcf9',
  roadMajor: '#fde8b6',
  roadMotorway: '#f8cd84',
  osmRail: '#c2c7d1',
  building: '#e9ebf0',
  buildingMid: '#dfe2e9',
  buildingTall: '#cfd5df',
  label: '#3c495d',
  labelHalo: '#ffffff',
  roadLabel: '#7a8597',
  casing: '#ffffff',
  stationFill: '#ffffff',
  sky: '#7db5ea',
  horizon: '#e7f0fa',
  fog: '#edf2f8',
  mapLight: '#ffffff',
  mapLightIntensity: 0.5,
  ambient: '#ffffff',
  ambientIntensity: 0.95,
  sun: '#fff6e6',
  sunIntensity: 1.5,
  daylight: 1,
};

const KL: [number, number] = [101.6958, 3.1466];

export interface SunInfo {
  /** Degrees above the horizon. */
  altitude: number;
  /** Compass degrees (0 = north, 90 = east). */
  azimuth: number;
}

export function sunAt(ms: number): SunInfo {
  const p = getSunPosition(ms, KL[1], KL[0]);
  // getSunPosition measures azimuth from south towards west, in radians.
  return { altitude: (p.altitude * 180) / Math.PI, azimuth: ((p.azimuth * 180) / Math.PI + 180 + 360) % 360 };
}

function parseHex(hex: string): RGB {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function toHex([r, g, b]: RGB): string {
  return '#' + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
}

// Text and outline colours switch sides at the midpoint instead of blending, because a blend of
// light-on-dark and dark-on-light labels is grey-on-grey.
const SNAP_KEYS = new Set<keyof Palette>(['label', 'labelHalo', 'roadLabel', 'casing', 'stationFill']);

function mix(a: Palette, b: Palette, t: number): Palette {
  const out = {} as Record<string, string | number>;
  for (const key of Object.keys(a) as (keyof Palette)[]) {
    const va = a[key];
    const vb = b[key];
    if (SNAP_KEYS.has(key)) out[key] = t < 0.5 ? va : vb;
    else if (typeof va === 'number' && typeof vb === 'number') out[key] = va + (vb - va) * t;
    else {
      const ca = parseHex(va as string);
      const cb = parseHex(vb as string);
      out[key] = toHex([ca[0] + (cb[0] - ca[0]) * t, ca[1] + (cb[1] - ca[1]) * t, ca[2] + (cb[2] - ca[2]) * t]);
    }
  }
  return out as unknown as Palette;
}

export interface Theme {
  palette: Palette;
  sun: SunInfo;
  /** Direction the light comes from, for the map's extrusion lighting and the vehicle lights. */
  light: { azimuth: number; altitude: number };
}

export function themeAt(mode: LightMode, ms: number): Theme {
  const sun = sunAt(ms);
  let palette: Palette;
  if (mode === 'day') palette = DAY;
  else if (mode === 'night') palette = NIGHT;
  // Sun altitude in degrees. Near the equator it moves about 1 degree every 4 minutes, so the
  // light-to-dark switch (2 to -1 degrees) takes about 12 minutes around sunset and sunrise.
  else if (sun.altitude >= 6) palette = DAY;
  else if (sun.altitude >= 2) palette = mix(GOLDEN, DAY, (sun.altitude - 2) / 4);
  else if (sun.altitude >= -1) palette = mix(DUSK, GOLDEN, (sun.altitude + 1) / 3);
  else if (sun.altitude >= -6) palette = mix(NIGHT, DUSK, (sun.altitude + 6) / 5);
  else palette = NIGHT;

  // Forced day mode at night keeps a pleasant mid-morning light; night uses a fixed "moon".
  let light = { azimuth: sun.azimuth, altitude: sun.altitude };
  if (mode === 'day' && sun.altitude < 20) light = { azimuth: 120, altitude: 45 };
  if (palette.daylight < 0.2 || (mode === 'night' && sun.altitude > -6)) light = { azimuth: 200, altitude: 50 };
  light.altitude = Math.max(8, light.altitude);
  return { palette, sun, light };
}

export function rgb(hex: string): RGB {
  return parseHex(hex);
}
