// deck.gl layers for the moving vehicles: every train car and bus is an instanced 3D box,
// oriented along its track or road and lit by the same sun as the buildings.

import { AmbientLight, DirectionalLight, LightingEffect } from '@deck.gl/core';
import { ScatterplotLayer } from '@deck.gl/layers';
import { SimpleMeshLayer } from '@deck.gl/mesh-layers';
import { CubeGeometry } from '@luma.gl/engine';
import type { BusState } from './buses';
import { offsetM, type LngLat } from './geo';
import type { Train } from './rail';
import { rgb, type Theme } from './theme';
import type { FeedKey, RGB } from './types';
import { VEHICLES_BEFORE_LAYER } from './style';

export const BUS_COLORS: Record<FeedKey, RGB> = {
  kl: [56, 189, 248],
  feeder: [192, 132, 252],
};
const BUNCH_COLOR: RGB = [255, 77, 79];

export interface VehicleInstance {
  kind: 'train' | 'bus';
  id: string;
  position: [number, number, number];
  yaw: number;
  scale: [number, number, number];
  color: [number, number, number, number];
}

/** Read by MapLibreOverlay to place a deck layer within the MapLibre layer stack. */
type BeforeId = { beforeId?: string };

export interface Ring {
  position: LngLat;
  color: [number, number, number, number];
  radius: number;
}

const CUBE = new CubeGeometry();
const DEG = Math.PI / 180;

/** Metres per screen pixel at the map centre (MapLibre uses 512 px tiles). */
export function metersPerPixel(zoom: number, lat: number): number {
  return (78271.517 * Math.cos(lat * DEG)) / 2 ** zoom;
}

function mixWhite(c: RGB, t: number): RGB {
  return [c[0] + (255 - c[0]) * t, c[1] + (255 - c[1]) * t, c[2] + (255 - c[2]) * t];
}

/**
 * One box per train car. Cars follow the curve of the track. Each direction is drawn just left
 * of the line (like road traffic in Malaysia) so opposite trains pass side by side instead of
 * through each other. When zoomed out, cars and buses grow to a minimum on-screen size so the
 * network stays readable, as Mini Tokyo 3D does.
 */
export function trainInstances(trains: Train[], mpp: number, selectedId: string | null, out: VehicleInstance[]): void {
  const width = Math.max(3.1, 5.6 * mpp);
  const height = Math.max(3.8, 4.4 * mpp);
  const side = Math.max(2.1, 3.1 * mpp);
  for (const t of trains) {
    const { line, pattern } = t;
    const carLen = Math.max(line.carLength, 10 * mpp);
    const pitch = carLen * 1.07;
    const half = (line.cars - 1) / 2;
    const selected = t.id === selectedId;
    const base = selected ? mixWhite(line.color, 0.45) : line.color;
    for (let j = 0; j < line.cars; j++) {
      const dc = Math.min(pattern.path.length, Math.max(0, t.d + (half - j) * pitch));
      const heading = pattern.path.bearingAt(dc, carLen / 2);
      const p = pattern.path.pointAt(dc);
      const left = (heading - 90) * DEG;
      const q = offsetM(p, Math.sin(left) * side, Math.cos(left) * side);
      out.push({
        kind: 'train',
        id: t.id,
        position: [q[0], q[1], height / 2],
        yaw: 90 - heading,
        scale: [(carLen / 2) * 0.96, width / 2, height / 2],
        color: [base[0], base[1], base[2], 255],
      });
    }
  }
}

export function busInstances(states: BusState[], mpp: number, selectedKey: string | null, out: VehicleInstance[]): void {
  const width = Math.max(2.6, 4.6 * mpp);
  const height = Math.max(3.2, 4.2 * mpp);
  const length = Math.max(12, 9.5 * mpp);
  for (const s of states) {
    const selected = s.bus.key === selectedKey;
    const c = selected ? mixWhite(BUS_COLORS[s.bus.feed], 0.5) : BUS_COLORS[s.bus.feed];
    out.push({
      kind: 'bus',
      id: s.bus.key,
      position: [s.pos[0], s.pos[1], height / 2],
      yaw: 90 - s.heading,
      scale: [length / 2, width / 2, height / 2],
      color: [c[0], c[1], c[2], s.stale ? 110 : 255],
    });
  }
}

export function bunchRings(states: BusState[], nowMs: number, out: Ring[]): void {
  const pulse = 0.5 + 0.5 * Math.sin(nowMs / 260);
  for (const s of states) {
    if (s.bus.bunched) out.push({ position: s.pos, color: [...BUNCH_COLOR, 150 + 90 * pulse], radius: 11 + 4 * pulse });
  }
}

export function vehicleLayers(instances: VehicleInstance[], rings: Ring[], daylight: number) {
  return [
    new ScatterplotLayer<Ring, BeforeId>({
      id: 'rings',
      data: rings,
      beforeId: VEHICLES_BEFORE_LAYER,
      getPosition: (r) => r.position,
      getRadius: (r) => r.radius,
      getLineColor: (r) => r.color,
      radiusUnits: 'pixels',
      lineWidthUnits: 'pixels',
      getLineWidth: 2.2,
      stroked: true,
      filled: false,
      parameters: { depthCompare: 'always', depthWriteEnabled: false },
    }),
    new SimpleMeshLayer<VehicleInstance, BeforeId>({
      id: 'vehicles',
      data: instances,
      beforeId: VEHICLES_BEFORE_LAYER,
      mesh: CUBE,
      getPosition: (d) => d.position,
      getOrientation: (d) => [0, d.yaw, 0],
      getScale: (d) => d.scale,
      getColor: (d) => d.color,
      // A higher ambient term at night makes vehicles read as lit against the dark city.
      material: { ambient: 0.62 - 0.22 * daylight, diffuse: 0.55, shininess: 28, specularColor: [70, 70, 70] },
      pickable: true,
    }),
  ];
}

export function lightingFor(theme: Theme): LightingEffect {
  const { azimuth, altitude } = theme.light;
  const a = azimuth * DEG;
  const h = altitude * DEG;
  return new LightingEffect({
    ambient: new AmbientLight({ color: rgb(theme.palette.ambient), intensity: theme.palette.ambientIntensity }),
    sun: new DirectionalLight({
      color: rgb(theme.palette.sun),
      intensity: theme.palette.sunIntensity,
      // Direction the light travels: from the sun towards the ground.
      direction: [-Math.sin(a) * Math.cos(h), -Math.cos(a) * Math.cos(h), -Math.sin(h)],
    }),
  });
}
