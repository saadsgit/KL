// Tour mode: the camera rides along with one vehicle after another, like a chase camera in a
// racing game. It alternates trains and buses in central Kuala Lumpur, or rides one rail line's
// trains, and stops as soon as the user touches the map.

import type { Map as MapLibreMap, PaddingOptions } from 'maplibre-gl';
import { lerpAngle, type LngLat } from './geo';

export type TourTarget = { kind: 'train'; id: string } | { kind: 'bus'; key: string };

export interface TourHooks {
  /** A vehicle worth watching, or null if there is none of that kind right now. `line` limits it to one rail line. */
  pick(kind: TourTarget['kind'], avoid: Set<string>, line: string | null): TourTarget | null;
  select(target: TourTarget): void;
  onChange(active: boolean): void;
  /** Where on screen to keep the vehicle, as map padding (it sits in the middle of the rest). */
  framing(): PaddingOptions;
}

const NO_PADDING: PaddingOptions = { top: 0, bottom: 0, left: 0, right: 0 };

const SHOT_MS = 26_000;
// Riding a line stays with each train longer.
const RIDE_MS = 60_000;
const FLY_MS = 2800;

const targetId = (t: TourTarget) => (t.kind === 'train' ? t.id : t.key);

export class Tour {
  active = false;
  /** The rail line being ridden, or null for the mixed city tour. */
  line: string | null = null;
  private target: TourTarget | null = null;
  private nextKind: TourTarget['kind'] = 'train';
  private switchAt = 0;
  private flying = false;
  private flyEnds = 0;
  private pickedAt = 0;
  private bearing = 0;
  private last = 0;
  private recent: string[] = [];

  constructor(
    private map: MapLibreMap,
    private hooks: TourHooks,
  ) {}

  get current(): TourTarget | null {
    return this.active ? this.target : null;
  }

  toggle(): void {
    if (this.active) this.stop();
    else this.start();
  }

  start(line: string | null = null): void {
    if (this.active && this.line === line) return;
    this.line = line;
    this.target = null;
    this.switchAt = 0;
    if (this.active) return;
    this.active = true;
    this.hooks.onChange(true);
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.line = null;
    this.target = null;
    this.flying = false;
    this.map.stop();
    this.map.easeTo({ padding: NO_PADDING, duration: 500 });
    this.hooks.onChange(false);
  }

  /** Call every frame with where the current target is drawn and which way it faces. */
  frame(now: number, pos: LngLat | null, heading: number): void {
    if (!this.active) return;
    const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;

    if (!this.target || now > this.switchAt) {
      this.next(now);
      return;
    }
    if (!pos) {
      // The vehicle reached its terminus or was hidden: move on.
      if (!this.flying || (this.flyEnds ? now > this.flyEnds : now > this.pickedAt + 1500)) this.next(now);
      return;
    }

    if (this.flying) {
      // Head for where the vehicle will be when the flight lands, then hand over to the chase.
      if (this.flyEnds === 0) {
        this.flyEnds = now + FLY_MS;
        this.bearing = heading;
        this.map.flyTo({
          center: pos,
          zoom: this.target.kind === 'train' ? 16.3 : 17.2,
          pitch: 68,
          bearing: heading,
          padding: this.hooks.framing(),
          duration: FLY_MS,
          curve: 1.6,
        });
      } else if (now > this.flyEnds + 100) {
        this.flying = false;
      }
      return;
    }

    // Chase camera: glide after the vehicle and turn with it, smoothly.
    this.bearing = lerpAngle(this.bearing, heading, Math.min(1, dt * 0.7));
    const c = this.map.getCenter();
    const k = Math.min(1, dt * 3.5);
    this.map.jumpTo({ center: [c.lng + (pos[0] - c.lng) * k, c.lat + (pos[1] - c.lat) * k], bearing: this.bearing });
  }

  private next(now: number): void {
    const avoid = new Set(this.recent);
    const kinds: TourTarget['kind'][] = this.line ? ['train'] : this.nextKind === 'train' ? ['train', 'bus'] : ['bus', 'train'];
    let pick: TourTarget | null = null;
    for (const kind of kinds) {
      pick = this.hooks.pick(kind, avoid, this.line);
      if (pick) break;
    }
    // On a quiet line every train may be in the recent list: allow repeats before giving up.
    if (!pick && this.line) pick = this.hooks.pick('train', new Set(), this.line);
    if (!pick) {
      this.switchAt = now + 2000; // nothing to watch yet (data still loading); try again soon
      return;
    }
    this.nextKind = pick.kind === 'train' ? 'bus' : 'train';
    this.target = pick;
    this.recent = [...this.recent.slice(-6), targetId(pick)];
    this.switchAt = now + (this.line ? RIDE_MS : SHOT_MS);
    this.flying = true;
    this.flyEnds = 0;
    this.pickedAt = now;
    this.hooks.select(pick);
  }
}
