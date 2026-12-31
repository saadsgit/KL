// Small geometry toolkit. Distances use the same local equirectangular formula as
// pipeline/common.py, so along-path distances computed in Python line up exactly.

export type LngLat = [number, number];

const DEG = Math.PI / 180;
export const M_PER_DEG_LAT = 110_574;
export const M_PER_DEG_LON_EQ = 111_320;

export function decodePolyline(text: string, precision = 5): LngLat[] {
  const factor = 10 ** precision;
  const out: LngLat[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < text.length) {
    for (let k = 0; k < 2; k++) {
      let shift = 0;
      let result = 0;
      let b: number;
      do {
        b = text.charCodeAt(index++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (k === 0) lat += delta;
      else lng += delta;
    }
    out.push([lng / factor, lat / factor]);
  }
  return out;
}

export function distanceM(a: LngLat, b: LngLat): number {
  const mid = ((a[1] + b[1]) / 2) * DEG;
  const dx = (b[0] - a[0]) * M_PER_DEG_LON_EQ * Math.cos(mid);
  const dy = (b[1] - a[1]) * M_PER_DEG_LAT;
  return Math.hypot(dx, dy);
}

/** Compass bearing in degrees (0 = north, 90 = east). */
export function bearingDeg(a: LngLat, b: LngLat): number {
  const mid = ((a[1] + b[1]) / 2) * DEG;
  const dx = (b[0] - a[0]) * M_PER_DEG_LON_EQ * Math.cos(mid);
  const dy = (b[1] - a[1]) * M_PER_DEG_LAT;
  return (Math.atan2(dx, dy) / DEG + 360) % 360;
}

/** Move a point by metres east/north. */
export function offsetM(p: LngLat, east: number, north: number): LngLat {
  return [p[0] + east / (M_PER_DEG_LON_EQ * Math.cos(p[1] * DEG)), p[1] + north / M_PER_DEG_LAT];
}

export function lerpAngle(a: number, b: number, t: number): number {
  const d = ((b - a + 540) % 360) - 180;
  return (a + d * t + 360) % 360;
}

export class Path {
  readonly coords: LngLat[];
  readonly cum: Float64Array;
  readonly length: number;

  constructor(coords: LngLat[]) {
    this.coords = coords.length > 1 ? coords : [coords[0], coords[0]];
    this.cum = new Float64Array(this.coords.length);
    for (let i = 1; i < this.coords.length; i++) {
      this.cum[i] = this.cum[i - 1] + distanceM(this.coords[i - 1], this.coords[i]);
    }
    this.length = this.cum[this.cum.length - 1];
  }

  /** Index of the segment containing along-distance d. */
  private segmentAt(d: number): number {
    let lo = 0;
    let hi = this.cum.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.cum[mid] <= d) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  pointAt(d: number): LngLat {
    const dd = Math.min(Math.max(d, 0), this.length);
    const i = this.segmentAt(dd);
    const a = this.coords[i];
    const b = this.coords[i + 1];
    const len = this.cum[i + 1] - this.cum[i];
    const t = len > 0 ? (dd - this.cum[i]) / len : 0;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }

  bearingAt(d: number, span = 8): number {
    const lo = Math.max(0, Math.min(d - span, this.length - 2 * span));
    const hi = Math.min(this.length, Math.max(d + span, 2 * span));
    return bearingDeg(this.pointAt(lo), this.pointAt(hi));
  }

  /** Nearest point on the path to (lng, lat), optionally within an along-distance window. */
  project(lng: number, lat: number, lo = -Infinity, hi = Infinity): { along: number; dist: number } | null {
    const kx = M_PER_DEG_LON_EQ * Math.cos(lat * DEG);
    const ky = M_PER_DEG_LAT;
    let best = Infinity;
    let bestAlong = 0;
    const start = lo > 0 ? this.segmentAt(lo) : 0;
    for (let i = start; i < this.coords.length - 1; i++) {
      if (this.cum[i] > hi) break;
      const a = this.coords[i];
      const b = this.coords[i + 1];
      const ax = (a[0] - lng) * kx;
      const ay = (a[1] - lat) * ky;
      const vx = (b[0] - lng) * kx - ax;
      const vy = (b[1] - lat) * ky - ay;
      const len2 = vx * vx + vy * vy;
      let t = len2 > 0 ? -(ax * vx + ay * vy) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dist = Math.hypot(ax + t * vx, ay + t * vy);
      if (dist < best) {
        best = dist;
        bestAlong = this.cum[i] + t * (this.cum[i + 1] - this.cum[i]);
      }
    }
    return best < Infinity ? { along: bestAlong, dist: best } : null;
  }

  bounds(): [LngLat, LngLat] {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of this.coords) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    return [
      [minX, minY],
      [maxX, maxY],
    ];
  }
}
