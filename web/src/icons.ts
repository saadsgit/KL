// Lucide icons (ISC licence), imported one by one so the bundle only carries the ones used.

import {
  BusFront,
  ChartColumn,
  ChevronRight,
  Crosshair,
  Info,
  Keyboard,
  Layers,
  Moon,
  Pause,
  Play,
  Radio,
  Route,
  Sun,
  SunMoon,
  TrainFront,
  TriangleExclamationPoint,
  X,
  createElement,
  type IconNode,
} from 'lucide';

const ICONS = {
  bus: BusFront,
  chart: ChartColumn,
  chevron: ChevronRight,
  follow: Crosshair,
  info: Info,
  keyboard: Keyboard,
  layers: Layers,
  moon: Moon,
  pause: Pause,
  play: Play,
  live: Radio,
  route: Route,
  sun: Sun,
  auto: SunMoon,
  train: TrainFront,
  alert: TriangleExclamationPoint,
  close: X,
} satisfies Record<string, IconNode>;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName, size = 18, strokeWidth = 2): SVGElement {
  const el = createElement(ICONS[name], {
    width: size,
    height: size,
    'stroke-width': strokeWidth,
    'aria-hidden': 'true',
    focusable: 'false',
  });
  el.classList.add('icon');
  return el;
}
