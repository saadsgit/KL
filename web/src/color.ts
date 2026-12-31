// Colour helpers in OKLab, a colour space where equal steps in lightness look equal to the eye.
// HSL lightness doesn't: +0.1 in HSL barely changes yellow or magenta but clearly lightens a
// dark green. See https://bottosson.github.io/posts/oklab/.

import type { RGB } from './types';

const toLinear = (c: number) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

const toSrgb = (c: number) => {
  const v = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, v)) * 255);
};

function oklab([r, g, b]: RGB): [number, number, number] {
  const R = toLinear(r);
  const G = toLinear(g);
  const B = toLinear(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** OKLab to linear sRGB (channels may fall outside 0-1 for colours outside the sRGB gamut). */
function linearRgb(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** Perceptual lightness of a colour, 0 (black) to 1 (white). */
export function lightness(c: RGB): number {
  return oklab(c)[0];
}

/**
 * The same colour made lighter by a fixed perceptual amount. The hue stays the same and the
 * saturation is scaled by `vividness`; if that colour doesn't exist on screens, the saturation is
 * reduced until it does.
 */
export function lighten(c: RGB, amount: number, max = 0.95, vividness = 1): RGB {
  const [L, a, b] = oklab(c);
  const target = Math.min(max, L + amount);
  let k = vividness;
  let rgb = linearRgb(target, a * k, b * k);
  for (let i = 0; i < 40 && rgb.some((v) => v < -1e-4 || v > 1 + 1e-4); i++) {
    k *= 0.93;
    rgb = linearRgb(target, a * k, b * k);
  }
  return [toSrgb(rgb[0]), toSrgb(rgb[1]), toSrgb(rgb[2])];
}
