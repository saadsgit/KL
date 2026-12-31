// Map controls around the panel: tour, lighting and layers, plus the tour caption, the hover
// tooltip, the loading screen and the page theme. Text from the live feed goes in as text nodes.

import { byId, h } from './dom';
import { icon, type IconName } from './icons';
import type { Palette, LightMode } from './theme';

export interface Prefs {
  trains: boolean;
  kl: boolean;
  feeder: boolean;
  trails: boolean;
  buildings: boolean;
}

export const DEFAULT_PREFS: Prefs = { trains: true, kl: true, feeder: true, trails: true, buildings: true };

const PREFS_KEY = 'kl3d.prefs';
const MODE_KEY = 'kl3d.lightMode';
const MODES: LightMode[] = ['auto', 'day', 'night'];

export function loadPrefs(): Prefs {
  try {
    return { ...DEFAULT_PREFS, ...(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function loadMode(): LightMode {
  const saved = localStorage.getItem(MODE_KEY);
  return saved === 'day' || saved === 'night' ? saved : 'auto';
}

export interface ControlHandlers {
  onPrefs(p: Prefs): void;
  onMode(m: LightMode): void;
  onTour(): void;
}

export class Controls {
  private prefs: Prefs;
  private mode: LightMode;
  private captionKey = '';

  constructor(
    private handlers: ControlHandlers,
    mode: LightMode,
    prefs: Prefs,
  ) {
    this.prefs = { ...prefs };
    this.mode = mode;
    document.querySelectorAll<HTMLElement>('[data-icon]').forEach((el) => el.replaceWith(icon(el.dataset.icon as IconName)));

    document.querySelectorAll<HTMLButtonElement>('.seg button').forEach((b) =>
      b.addEventListener('click', () => this.chooseMode(b.dataset.mode as LightMode)),
    );
    byId('btn-mode').addEventListener('click', () => this.cycleMode());
    this.setMode(mode);

    const pop = byId('layers');
    byId('btn-layers').addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleLayers();
    });
    document.addEventListener('click', (e) => {
      if (!pop.hidden && !pop.contains(e.target as Node)) this.toggleLayers(false);
    });
    pop.querySelectorAll<HTMLInputElement>('input[data-pref]').forEach((input) => {
      const key = input.dataset.pref as keyof Prefs;
      input.checked = this.prefs[key];
      input.addEventListener('change', () => {
        this.prefs[key] = input.checked;
        localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs));
        handlers.onPrefs({ ...this.prefs });
      });
    });

    byId('btn-tour').addEventListener('click', () => handlers.onTour());
  }

  // ---------- lighting ----------

  private chooseMode(m: LightMode): void {
    this.setMode(m);
    localStorage.setItem(MODE_KEY, m);
    this.handlers.onMode(m);
  }

  cycleMode(): void {
    this.chooseMode(MODES[(MODES.indexOf(this.mode) + 1) % MODES.length]);
  }

  private setMode(mode: LightMode): void {
    this.mode = mode;
    document.querySelectorAll<HTMLButtonElement>('.seg button').forEach((b) =>
      b.setAttribute('aria-checked', String(b.dataset.mode === mode)),
    );
    const cycle = byId('btn-mode');
    cycle.replaceChildren(icon(mode === 'day' ? 'sun' : mode === 'night' ? 'moon' : 'auto'));
    cycle.title = `Lighting: ${mode === 'auto' ? 'follows the sun' : mode} (L)`;
  }

  // ---------- layers ----------

  get layersOpen(): boolean {
    return !byId('layers').hidden;
  }

  toggleLayers(open?: boolean): void {
    const pop = byId('layers');
    const show = open ?? pop.hidden;
    pop.hidden = !show;
    byId('btn-layers').setAttribute('aria-expanded', String(show));
  }

  // ---------- tour ----------

  setTour(on: boolean): void {
    const b = byId('btn-tour');
    b.setAttribute('aria-pressed', String(on));
    b.replaceChildren(icon(on ? 'pause' : 'play'), h('span', { class: 'ctl-label' }, on ? 'Touring' : 'Tour'));
    b.title = on ? 'Stop the tour (T)' : 'Tour the city (T)';
    document.body.classList.toggle('touring', on);
  }

  /** The caption under the tour: what the camera is riding along with. */
  setCaption(content: { lead?: HTMLElement; title: string; detail: string; onStop: () => void } | null): void {
    const el = byId('caption');
    if (!content) {
      el.hidden = true;
      this.captionKey = '';
      return;
    }
    // Rebuild only when the text changes, so a click on the stop button is never lost.
    const key = [content.lead?.textContent, content.lead?.className, content.lead?.style.cssText, content.title, content.detail].join('|');
    if (key === this.captionKey && !el.hidden) return;
    this.captionKey = key;
    el.replaceChildren(
      h('span', { class: 'rec' }, h('i'), 'Tour'),
      content.lead ?? '',
      h('span', { class: 'caption-text' }, h('b', {}, content.title), content.detail ? h('span', {}, content.detail) : ''),
      h('button', { type: 'button', class: 'caption-stop', onclick: content.onStop }, icon('close', 14), 'Stop'),
    );
    el.hidden = false;
  }

  // ---------- theme, tooltip, loading ----------

  setTheme(light: boolean, palette: Pick<Palette, 'sky' | 'horizon'>): void {
    document.body.dataset.theme = light ? 'light' : 'dark';
    document.body.style.setProperty('--sky', palette.sky);
    document.body.style.setProperty('--horizon', palette.horizon);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', light ? '#f1f0ec' : '#070b14');
  }

  showTooltip(x: number, y: number, lead: Node, title: string, detail: string): void {
    const el = byId('tooltip');
    el.replaceChildren(lead, h('b', {}, title), detail ? h('span', {}, detail) : '');
    el.hidden = false;
    const flip = x + 14 + el.offsetWidth > window.innerWidth - 8;
    el.style.left = `${flip ? x - el.offsetWidth - 28 : x}px`;
    el.style.top = `${y}px`;
  }

  hideTooltip(): void {
    byId('tooltip').hidden = true;
  }

  doneLoading(): void {
    byId('loading').classList.add('done');
  }
}
