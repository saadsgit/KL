// Lucide icons (ISC licence), imported one by one so the bundle only carries the ones used.

import {
  ArrowLeft,
  BusFront,
  ChartColumn,
  ChevronRight,
  CircleCheck,
  Crosshair,
  Info,
  Layers,
  LocateFixed,
  MapPin,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Play,
  Route,
  Search,
  Sun,
  SunMoon,
  TrainFront,
  TriangleExclamationPoint,
  X,
  createElement,
  type IconNode,
} from 'lucide';

const ICONS = {
  back: ArrowLeft,
  bus: BusFront,
  chart: ChartColumn,
  chevron: ChevronRight,
  check: CircleCheck,
  follow: Crosshair,
  info: Info,
  layers: Layers,
  locate: LocateFixed,
  pin: MapPin,
  moon: Moon,
  collapse: PanelLeftClose,
  expand: PanelLeftOpen,
  pause: Pause,
  play: Play,
  route: Route,
  search: Search,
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
