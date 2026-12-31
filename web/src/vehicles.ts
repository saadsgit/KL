// deck.gl layers for everything that moves: train cars and buses as lit 3D boxes, the light
// trails they leave behind (like a long-exposure photo), a ping when a train pulls into a
// station, a beam over the selected vehicle and red tethers between bunched buses.

import { AmbientLight, DirectionalLight, LightingEffect, type Accessor, type DefaultProps } from '@deck.gl/core';
import { LineLayer, PathLayer, ScatterplotLayer, type PathLayerProps } from '@deck.gl/layers';
import { SimpleMeshLayer } from '@deck.gl/mesh-layers';
import { CubeGeometry } from '@luma.gl/engine';
import type { Bunch, BusState, BusTracker } from './buses';
import { distanceM, offsetM, type LngLat } from './geo';
import { locate, type Train } from './rail';
import { VEHICLES_BEFORE_LAYER } from './style';
import { rgb, type Theme } from './theme';
import type { FeedKey, RGB } from './types';

export const BUS_COLORS: Record<FeedKey, RGB> = {
  kl: [56, 189, 248],
  feeder: [192, 132, 252],
};
const BUNCH_COLOR: RGB = [255, 77, 94];
/** Trails run just above the track or road surface, below the vehicles. */
const TRAIL_Z = 0.8;
const PING_S = 2.6;
const DEG = Math.PI / 180;

export interface VehicleInstance {
  kind: 'train' | 'bus';
  id: string;
  position: [number, number, number];
  yaw: number;
  scale: [number, number, number];
  color: [number, number, number, number];
}

interface Ring {
  position: LngLat;
  color: [number, number, number, number];
  radius: number;
  width: number;
}

interface Tether {
  from: LngLat;
  to: LngLat;
  color: [number, number, number, number];
}

export type Selected = { kind: 'train'; id: string } | { kind: 'bus'; key: string } | null;

export interface SceneInput {
  trains: Train[];
  buses: BusState[];
  bunches: Bunch[];
  tracker: BusTracker;
  nowMs: number;
  /** Unix seconds the buses are drawn at (live time minus the display delay). */
  busTime: number;
  zoom: number;
  mpp: number;
  daylight: number;
  trails: boolean;
  selected: Selected;
  /** When a line is in focus, everything else fades back. */
  focusLine: string | null;
  /** Bus route key of the focused line, for lines run by buses (Sunway BRT). */
  focusRoute: string | null;
}

export interface SceneOutput {
  layers: unknown[];
  /** Where the selected vehicle is drawn, for the camera to follow. */
  selectedPos: LngLat | null;
  selectedHeading: number;
}

/** Metres per screen pixel at the map centre (MapLibre uses 512 px tiles). */
export function metersPerPixel(zoom: number, lat: number): number {
  return (78271.517 * Math.cos(lat * DEG)) / 2 ** zoom;
}

function mixWhite(c: RGB, t: number): RGB {
  return [c[0] + (255 - c[0]) * t, c[1] + (255 - c[1]) * t, c[2] + (255 - c[2]) * t];
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/**
 * The same hue, made vivid: saturation and lightness are pushed up so even dark line colours
 * (the Sri Petaling maroon, the Sunway teal) glow when light is added at night.
 */
function vivid([r, g, b]: RGB): RGB {
  const R = r / 255;
  const G = g / 255;
  const B = b / 255;
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  let sat = 0;
  if (d > 0) {
    sat = d / (1 - Math.abs(2 * l - 1));
    h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  }
  const S = Math.max(sat, 0.8);
  const L = Math.min(0.66, Math.max(l, 0.56));
  const c = (1 - Math.abs(2 * L - 1)) * S;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = L - c / 2;
  const [r1, g1, b1] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
  return [Math.round((r1 + m) * 255), Math.round((g1 + m) * 255), Math.round((b1 + m) * 255)];
}

/** Trails are a lighter tint of the vehicle colour, so they read as light, not as more vehicle. */
function trailColor(c: RGB, night: boolean): RGB {
  return mixWhite(c, night ? 0.45 : 0.15);
}

/** Seconds of travel a trail covers. Longer when zoomed out, so trails stay visible on screen. */
function trailSeconds(zoom: number): number {
  return Math.min(160, Math.max(14, 28 * 2 ** ((15 - zoom) * 0.8)));
}

type FadeProps = { getFade: Accessor<unknown, number> };

/**
 * A PathLayer whose opacity fades smoothly along each path. A plain PathLayer colours each
 * segment in one flat colour, so a fading trail shows visible steps. Here every vertex carries a
 * fade value (0 = invisible, 1 = full colour) that the shader blends pixel by pixel along each
 * segment, the same way deck.gl's TripsLayer fades by timestamp.
 */
class FadePathLayer<ExtraProps extends {} = {}> extends PathLayer<unknown, Required<FadeProps> & ExtraProps> {
  static layerName = 'FadePathLayer';
  static defaultProps: DefaultProps<FadeProps & PathLayerProps> = { getFade: { type: 'accessor', value: 1 } };

  getShaders() {
    const shaders = super.getShaders();
    shaders.inject = {
      'vs:#decl': 'in float instanceFade;\nin float instanceNextFade;\nout float vFade;\n',
      'vs:#main-end':
        'vFade = mix(instanceFade, instanceNextFade, clamp(vPathPosition.y / max(vPathLength, 1e-6), 0.0, 1.0));\n',
      'fs:#decl': 'in float vFade;\n',
      'fs:DECKGL_FILTER_COLOR': 'color.a *= vFade;\n',
    };
    return shaders;
  }

  initializeState() {
    super.initializeState();
    this.getAttributeManager()!.addInstanced({
      fades: {
        size: 1,
        accessor: 'getFade',
        shaderAttributes: { instanceFade: { vertexOffset: 0 }, instanceNextFade: { vertexOffset: 1 } },
      },
    });
  }
}

/** Growable buffers for a FadePathLayer in binary mode: a position, colour and fade per vertex. */
class PathBuffer {
  private positions = new Float64Array(8192 * 3);
  private colors = new Uint8Array(8192 * 4);
  private fades = new Float32Array(8192);
  private starts: number[] = [0];
  private n = 0;

  reset(): void {
    this.n = 0;
    this.starts = [0];
  }

  push(lng: number, lat: number, z: number, c: RGB, a: number, fade: number): void {
    if (this.n + 1 > this.fades.length) {
      const pos = new Float64Array(this.positions.length * 2);
      pos.set(this.positions);
      this.positions = pos;
      const col = new Uint8Array(this.colors.length * 2);
      col.set(this.colors);
      this.colors = col;
      const fades = new Float32Array(this.fades.length * 2);
      fades.set(this.fades);
      this.fades = fades;
    }
    const i = this.n++;
    this.positions[i * 3] = lng;
    this.positions[i * 3 + 1] = lat;
    this.positions[i * 3 + 2] = z;
    this.colors[i * 4] = c[0];
    this.colors[i * 4 + 1] = c[1];
    this.colors[i * 4 + 2] = c[2];
    this.colors[i * 4 + 3] = a;
    this.fades[i] = fade;
  }

  /** Close the current path; paths with fewer than two vertices are dropped. */
  end(): void {
    const start = this.starts[this.starts.length - 1];
    if (this.n - start < 2) this.n = start;
    else this.starts.push(this.n);
  }

  get pathCount(): number {
    return this.starts.length - 1;
  }

  data() {
    return {
      length: this.pathCount,
      startIndices: this.starts,
      attributes: {
        getPath: { value: this.positions.subarray(0, this.n * 3), size: 3 },
        getColor: { value: this.colors.subarray(0, this.n * 4), size: 4, normalized: true },
        getFade: { value: this.fades.subarray(0, this.n), size: 1 },
      },
    };
  }
}

const CUBE = new CubeGeometry();

/** Read by MapLibreOverlay to place a deck layer within the MapLibre layer stack. */
type BeforeId = { beforeId?: string };

export class VehicleScene {
  private trails = new PathBuffer();
  private beam = new PathBuffer();
  /** A path along each vehicle's body, drawn wide and soft at night as a neon glow. */
  private glow = new PathBuffer();

  build(input: SceneInput): SceneOutput {
    const { trains, buses, mpp, daylight, nowMs } = input;
    const night = daylight < 0.5;
    const backdrop: RGB = night ? [12, 17, 30] : [236, 236, 232];
    const instances: VehicleInstance[] = [];
    // The selected vehicle is drawn a second time where buildings hide it, like an x-ray.
    const xray: VehicleInstance[] = [];
    const rings: Ring[] = [];
    const tethers: Tether[] = [];
    this.trails.reset();
    this.beam.reset();
    this.glow.reset();

    // Train car size grows to a minimum on-screen size when zoomed out, as Mini Tokyo 3D does.
    const carWidth = Math.max(3.2, 5.2 * mpp);
    const carHeight = Math.max(3.8, 4.4 * mpp);
    // Each direction runs just left of the line (like traffic in Malaysia), so trains pass side by side.
    const side = Math.max(2.2, 3.5 * mpp);
    const trailT = trailSeconds(input.zoom);
    const trailAlpha = night ? 230 : 190;
    const step = Math.max(6, 14 * mpp);

    let selectedPos: LngLat | null = null;
    let selectedHeading = 0;
    let selectedColor: RGB = [255, 255, 255];
    let selectedHeight = 0;

    for (const t of trains) {
      const { line, pattern } = t;
      const path = pattern.path;
      const selected = input.selected?.kind === 'train' && input.selected.id === t.id;
      const faded = input.focusLine !== null && line.id !== input.focusLine && !selected;
      // At night cars are a lighter tint of the line colour so they glow against the dark city;
      // by day the full colour stands out best against the white buildings.
      // At night a car is a bright, nearly white core inside a glow of its line colour, like a
      // neon tube. By day the full line colour stands out best against the white buildings.
      const lit = night ? mixWhite(vivid(line.color), 0.5) : mix(line.color, [0, 0, 0], 0.06);
      const color = selected ? mixWhite(line.color, night ? 0.85 : 0.7) : faded ? mix(lit, backdrop, 0.78) : lit;
      const glowing = night && !faded;
      const carLen = Math.max(line.carLength, 8.5 * mpp);
      const pitch = carLen * 1.07;
      const half = (line.cars - 1) / 2;
      for (let j = 0; j < line.cars; j++) {
        const dc = Math.min(path.length, Math.max(0, t.d + (half - j) * pitch));
        const heading = path.bearingAt(dc, carLen / 2);
        const q = sideOffset(path.pointAt(dc), heading, side);
        const car: VehicleInstance = {
          kind: 'train',
          id: t.id,
          position: [q[0], q[1], carHeight / 2],
          yaw: 90 - heading,
          scale: [(carLen / 2) * 0.96, carWidth / 2, carHeight / 2],
          color: [color[0], color[1], color[2], 255],
        };
        instances.push(car);
        if (selected) xray.push(car);
      }
      if (glowing) {
        // The glow follows the track from the back of the last car to the front of the first.
        const g = vivid(line.color);
        const reach = half * pitch + carLen * 0.45;
        const n = line.cars + 1;
        for (let k = 0; k <= n; k++) {
          const x = Math.min(path.length, Math.max(0, t.d - reach + (2 * reach * k) / n));
          const q = sideOffset(path.pointAt(x), path.bearingAt(x, carLen / 2), side);
          this.glow.push(q[0], q[1], carHeight / 2, g, selected ? 255 : 230, 1);
        }
        this.glow.end();
      }
      if (selected) {
        const heading = path.bearingAt(t.d, carLen);
        selectedPos = sideOffset(path.pointAt(t.d), heading, side);
        selectedHeading = heading;
        selectedColor = line.color;
        selectedHeight = carHeight;
      }

      if (input.trails && !faded) {
        // A thin streak of light along the track, from where the back of the train was a
        // moment ago up to where it is now. It is thinner and lower than the cars so it never
        // reads as more carriages.
        const rear = half * pitch + carLen / 2;
        const head = t.d - rear;
        const tail = locate(pattern, Math.max(0, t.tau - trailT)).d - rear;
        const span = head - Math.max(0, tail);
        if (span > 4) {
          const from = head - span;
          const n = Math.min(32, Math.max(6, Math.ceil(span / step)));
          for (let k = 0; k <= n; k++) {
            const f = k / n;
            const x = from + span * f;
            const q = sideOffset(path.pointAt(x), path.bearingAt(x, 10), side);
            this.trails.push(q[0], q[1], TRAIL_Z, trailColor(line.color, night), trailAlpha, f ** 1.6);
          }
          this.trails.end();
        }
      }

      // A ripple on the ground when a train pulls into a station.
      if (t.dwelling && !faded) {
        const stop = pattern.stops[t.stopIdx];
        const age = t.tau - stop.arr;
        if (age >= 0 && age < PING_S) {
          const f = age / PING_S;
          const c = mixWhite(line.color, 0.35);
          rings.push({
            position: path.pointAt(stop.d),
            color: [c[0], c[1], c[2], Math.round(230 * (1 - f) ** 1.3)],
            radius: 5 + 26 * (1 - (1 - f) ** 3),
            width: 2.2,
          });
        }
      }
    }

    const busWidth = Math.max(2.8, 4.8 * mpp);
    const busHeight = Math.max(3.4, 4.2 * mpp);
    const busLen = Math.max(12, 9 * mpp);
    for (const s of buses) {
      const selected = input.selected?.kind === 'bus' && input.selected.key === s.bus.key;
      const faded = input.focusLine !== null && !selected && s.bus.route?.key !== input.focusRoute;
      const busColor = BUS_COLORS[s.bus.feed];
      const base = night ? mixWhite(vivid(busColor), 0.45) : busColor;
      const c = selected ? mixWhite(busColor, night ? 0.85 : 0.6) : faded ? mix(base, backdrop, 0.75) : base;
      if (night && !faded && !s.stale) {
        const ahead = offsetM(s.pos, Math.sin(s.heading * DEG) * (busLen / 2), Math.cos(s.heading * DEG) * (busLen / 2));
        const behind = offsetM(s.pos, -Math.sin(s.heading * DEG) * (busLen / 2), -Math.cos(s.heading * DEG) * (busLen / 2));
        const g = vivid(busColor);
        this.glow.push(behind[0], behind[1], busHeight / 2, g, selected ? 255 : 220, 1);
        this.glow.push(ahead[0], ahead[1], busHeight / 2, g, selected ? 255 : 220, 1);
        this.glow.end();
      }
      const box: VehicleInstance = {
        kind: 'bus',
        id: s.bus.key,
        position: [s.pos[0], s.pos[1], busHeight / 2],
        yaw: 90 - s.heading,
        scale: [busLen / 2, busWidth / 2, busHeight / 2],
        color: [c[0], c[1], c[2], s.stale ? 110 : 255],
      };
      instances.push(box);
      if (selected) xray.push(box);
      if (selected) {
        selectedPos = s.pos;
        selectedHeading = s.heading;
        selectedColor = busColor;
        selectedHeight = busHeight;
      }
      if (input.trails && !s.stale && !faded) this.busTrail(input, s, trailT * 1.6, busLen / 2, busColor, night, trailAlpha, step);
      if (s.bus.bunched && !faded) {
        const pulse = 0.5 + 0.5 * Math.sin(nowMs / 260);
        rings.push({ position: s.pos, color: [...BUNCH_COLOR, Math.round(140 + 100 * pulse)], radius: 11 + 4 * pulse, width: 2.2 });
      }
    }

    // Red tethers between buses that are bunched together.
    if (input.bunches.length) {
      const where = new Map(buses.map((s) => [s.bus.key, s.pos]));
      const alpha = Math.round(150 + 80 * (0.5 + 0.5 * Math.sin(nowMs / 260)));
      for (const b of input.bunches) {
        for (let i = 1; i < b.buses.length; i++) {
          const a = where.get(b.buses[i - 1].key);
          const z = where.get(b.buses[i].key);
          if (a && z && distanceM(a, z) < 1500) tethers.push({ from: a, to: z, color: [...BUNCH_COLOR, alpha] });
        }
      }
    }

    // A beam of light over the selected vehicle, fading upwards.
    if (selectedPos) {
      const top = Math.min(1400, Math.max(90, 150 * mpp));
      const c = night ? mixWhite(selectedColor, 0.35) : selectedColor;
      const n = 10;
      for (let k = 0; k <= n; k++) {
        const f = k / n;
        this.beam.push(selectedPos[0], selectedPos[1], selectedHeight + top * f, c, 240, (1 - f) ** 1.6);
      }
      this.beam.end();
      const pulse = 0.5 + 0.5 * Math.sin(nowMs / 320);
      rings.push({ position: selectedPos, color: [255, 255, 255, Math.round(170 + 70 * pulse)], radius: 16 + 3 * pulse, width: 2 });
    }

    return {
      layers: this.layers(instances, xray, rings, tethers, input, Math.max(carWidth, busWidth)),
      selectedPos,
      selectedHeading,
    };
  }

  private busTrail(input: SceneInput, s: BusState, T: number, rear: number, color: RGB, night: boolean, alpha: number, step: number) {
    const before = input.tracker.stateAt(s.bus, input.busTime - T, input.nowMs / 1000);
    const c = trailColor(color, night);
    const shape = s.bus.shape;
    if (shape && s.along != null && before.along != null) {
      const head = s.along - rear;
      const from = Math.max(0, before.along - rear);
      const span = head - from;
      if (span < 4 || span > 4000) return;
      const n = Math.min(28, Math.max(5, Math.ceil(span / step)));
      for (let k = 0; k <= n; k++) {
        const f = k / n;
        const q = shape.path.pointAt(from + span * f);
        this.trails.push(q[0], q[1], TRAIL_Z, c, alpha, f ** 1.6);
      }
    } else {
      const d = distanceM(before.pos, s.pos);
      if (d < rear + 4 || d > 1500) return;
      // Stop the streak at the back of the bus.
      const end = (d - rear) / d;
      const n = 8;
      for (let k = 0; k <= n; k++) {
        const f = k / n;
        const g = f * end;
        this.trails.push(
          before.pos[0] + (s.pos[0] - before.pos[0]) * g,
          before.pos[1] + (s.pos[1] - before.pos[1]) * g,
          TRAIL_Z,
          c,
          alpha,
          f ** 1.6,
        );
      }
    }
    this.trails.end();
  }

  private layers(
    instances: VehicleInstance[],
    xray: VehicleInstance[],
    rings: Ring[],
    tethers: Tether[],
    input: SceneInput,
    vehicleWidth: number,
  ) {
    const night = input.daylight < 0.5;
    // Light adds up at night, like a long exposure; by day trails blend normally.
    const glow = night
      ? {
          blend: true,
          blendColorSrcFactor: 'src-alpha',
          blendColorDstFactor: 'one',
          blendAlphaSrcFactor: 'one',
          blendAlphaDstFactor: 'one-minus-src-alpha',
          depthWriteEnabled: false,
        }
      : { depthWriteEnabled: false };
    const thin = input.zoom < 12.5;
    return [
      new FadePathLayer<BeforeId>({
        id: 'trails',
        beforeId: VEHICLES_BEFORE_LAYER,
        data: this.trails.data() as never,
        _pathType: 'open',
        getWidth: thin ? 1.8 : 2.6,
        widthUnits: 'pixels',
        billboard: true,
        // Round joints overlap their neighbours and show up as beads on a see-through line.
        jointRounded: false,
        capRounded: true,
        parameters: glow as never,
        visible: this.trails.pathCount > 0,
      }),
      // Neon at night: a thin rim of coloured light around each bright vehicle. It fades as you
      // zoom out, where vehicles crowd together.
      new FadePathLayer<BeforeId>({
        id: 'glow',
        beforeId: VEHICLES_BEFORE_LAYER,
        data: this.glow.data() as never,
        _pathType: 'open',
        getWidth: vehicleWidth * 1.5,
        widthUnits: 'meters',
        widthMinPixels: 5,
        widthMaxPixels: 30,
        billboard: true,
        capRounded: true,
        opacity: Math.min(0.34, Math.max(0.14, 0.14 + (input.zoom - 12) * 0.1)),
        parameters: glow as never,
        visible: night && this.glow.pathCount > 0,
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
        // Nearly self-lit at night, so the colours stay bright; a little shading keeps the boxes 3D.
        material: night
          ? { ambient: 0.9, diffuse: 0.3, shininess: 32, specularColor: [60, 60, 60] }
          : { ambient: 0.42, diffuse: 0.55, shininess: 28, specularColor: [70, 70, 70] },
        pickable: true,
      }),
      new SimpleMeshLayer<VehicleInstance, BeforeId>({
        id: 'vehicle-xray',
        data: xray,
        beforeId: VEHICLES_BEFORE_LAYER,
        mesh: CUBE,
        getPosition: (d) => d.position,
        getOrientation: (d) => [0, d.yaw, 0],
        getScale: (d) => d.scale,
        getColor: (d) => [d.color[0], d.color[1], d.color[2], 130],
        material: { ambient: 1, diffuse: 0, shininess: 0, specularColor: [0, 0, 0] },
        // Only where something nearer already covers it.
        parameters: { depthCompare: 'greater', depthWriteEnabled: false },
        visible: xray.length > 0,
      }),
      new LineLayer<Tether, BeforeId>({
        id: 'tethers',
        data: tethers,
        beforeId: VEHICLES_BEFORE_LAYER,
        getSourcePosition: (d) => d.from,
        getTargetPosition: (d) => d.to,
        getColor: (d) => d.color,
        getWidth: 2.5,
        widthUnits: 'pixels',
        parameters: { depthCompare: 'always', depthWriteEnabled: false },
      }),
      new ScatterplotLayer<Ring, BeforeId>({
        id: 'rings',
        data: rings,
        beforeId: VEHICLES_BEFORE_LAYER,
        getPosition: (r) => r.position,
        getRadius: (r) => r.radius,
        getLineColor: (r) => r.color,
        getLineWidth: (r) => r.width,
        radiusUnits: 'pixels',
        lineWidthUnits: 'pixels',
        stroked: true,
        filled: false,
        parameters: { depthCompare: 'always', depthWriteEnabled: false },
      }),
      // The beam is drawn twice: a soft wide halo and a bright core.
      new FadePathLayer<BeforeId>({
        id: 'beam-halo',
        beforeId: VEHICLES_BEFORE_LAYER,
        data: this.beam.data() as never,
        _pathType: 'open',
        getWidth: 16,
        widthUnits: 'pixels',
        billboard: true,
        capRounded: true,
        opacity: 0.28,
        parameters: glow as never,
        visible: this.beam.pathCount > 0,
      }),
      new FadePathLayer<BeforeId>({
        id: 'beam',
        beforeId: VEHICLES_BEFORE_LAYER,
        data: this.beam.data() as never,
        _pathType: 'open',
        getWidth: 4,
        widthUnits: 'pixels',
        billboard: true,
        capRounded: true,
        parameters: glow as never,
        visible: this.beam.pathCount > 0,
      }),
    ];
  }
}

function sideOffset(p: LngLat, heading: number, side: number): LngLat {
  const left = (heading - 90) * DEG;
  return offsetM(p, Math.sin(left) * side, Math.cos(left) * side);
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
