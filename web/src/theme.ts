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
  /** Soft glow over major roads, like street lights seen from the air. */
  roadGlow: string;
  roadGlowOpacity: number;
  osmRail: string;
  building: string;
  buildingMid: string;
  buildingTall: string;
  label: string;
  labelHalo: string;
  roadLabel: string;
  casing: string;
  /** Blurred halo in the line colour around each rail line. */
  railGlowOpacity: number;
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

// Night: an ink-blue city under sodium-lit highways, rail lines glowing like neon.
const NIGHT: Palette = {
  land: '#080c16',
  park: '#0b1614',
  water: '#081829',
  roadMinor: '#111929',
  roadMid: '#162034',
  roadMajor: '#1c2740',
  roadMotorway: '#232f4c',
  roadGlow: '#ffa24a',
  roadGlowOpacity: 0.15,
  osmRail: '#1a2236',
  building: '#131b2b',
  buildingMid: '#1a2438',
  buildingTall: '#253149',
  label: '#93a1bb',
  labelHalo: '#070b14',
  roadLabel: '#56637c',
  casing: '#070b14',
  railGlowOpacity: 0.36,
  stationFill: '#f4f7fc',
  sky: '#02040a',
  horizon: '#171c38',
  fog: '#0a0f1c',
  mapLight: '#b4c6ee',
  mapLightIntensity: 0.3,
  // These two light only the vehicles. White keeps their neon colours true.
  ambient: '#ffffff',
  ambientIntensity: 1.0,
  sun: '#ffffff',
  sunIntensity: 0.6,
  daylight: 0,
};

const DUSK: Palette = {
  land: '#1b1c33',
  park: '#1c292b',
  water: '#1a2a4a',
  roadMinor: '#282a45',
  roadMid: '#31334f',
  roadMajor: '#443e5b',
  roadMotorway: '#5a4a61',
  roadGlow: '#ff9a3d',
  roadGlowOpacity: 0.14,
  osmRail: '#383a56',
  building: '#31334e',
  buildingMid: '#3b3d5c',
  buildingTall: '#48496b',
  label: '#eee2d9',
  labelHalo: '#1b1c33',
  roadLabel: '#a796a3',
  casing: '#1b1c33',
  railGlowOpacity: 0.26,
  stationFill: '#fff4e8',
  sky: '#2b3978',
  horizon: '#f29a62',
  fog: '#594665',
  mapLight: '#ffc9a3',
  mapLightIntensity: 0.4,
  ambient: '#fff0e8',
  ambientIntensity: 1.0,
  sun: '#ffd2ad',
  sunIntensity: 0.8,
  daylight: 0.35,
};

const GOLDEN: Palette = {
  land: '#f2e9df',
  park: '#dfe3cb',
  water: '#b4c9df',
  roadMinor: '#fffaf2',
  roadMid: '#fff4e6',
  roadMajor: '#fbe0b8',
  roadMotorway: '#f4c48d',
  roadGlow: '#ffb066',
  roadGlowOpacity: 0.04,
  osmRail: '#d6ccc4',
  building: '#f8efe5',
  buildingMid: '#f0e4d8',
  buildingTall: '#e5d5c8',
  label: '#4b3f44',
  labelHalo: '#fff8f0',
  roadLabel: '#8c7c79',
  casing: '#fff8f0',
  railGlowOpacity: 0.1,
  stationFill: '#ffffff',
  sky: '#9fb3e0',
  horizon: '#ffc68e',
  fog: '#f3dfcb',
  mapLight: '#ffcf9f',
  mapLightIntensity: 0.28,
  ambient: '#ffe3cc',
  ambientIntensity: 0.95,
  sun: '#ffb47a',
  sunIntensity: 1.4,
  daylight: 0.85,
};

// Day: a white architectural model on warm paper, with crisp coloured lines.
const DAY: Palette = {
  land: '#ebeae4',
  park: '#dfe8d6',
  water: '#bcd5e9',
  roadMinor: '#ffffff',
  roadMid: '#ffffff',
  roadMajor: '#fdf0da',
  roadMotorway: '#f9dcae',
  roadGlow: '#ffffff',
  roadGlowOpacity: 0,
  osmRail: '#d4d6dc',
  building: '#fcfcfb',
  buildingMid: '#f4f4f2',
  buildingTall: '#e9eaec',
  label: '#3a4252',
  labelHalo: '#ffffff',
  roadLabel: '#8a919e',
  casing: '#ffffff',
  railGlowOpacity: 0.12,
  stationFill: '#ffffff',
  sky: '#8fbfee',
  horizon: '#eef4fb',
  fog: '#f1f3f6',
  mapLight: '#ffffff',
  mapLightIntensity: 0.26,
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
