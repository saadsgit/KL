// DOM panels. Text that comes from the live feed is always inserted as text nodes, never HTML.

import type { Bunch, FeedStatus } from './buses';
import { icon, type IconName } from './icons';
import type { RailLine } from './rail';
import type { LightMode } from './theme';
import { formatAgo, formatKlDate, formatKlTime } from './time';
import type { FeedKey, ReliabilityJson, ReliabilityRoute } from './types';

type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, string | boolean | EventListener | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === 'number' ? String(c) : c);
  }
  return el;
}

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function badge(text: string, color: string, ink: string, extra = ''): HTMLElement {
  const el = h('span', { class: `badge ${extra}`.trim() }, text);
  el.style.setProperty('--c', color);
  el.style.setProperty('--ink', ink);
  return el;
}

export function routeBadge(text: string, feed: FeedKey, extra = ''): HTMLElement {
  return h('span', { class: `badge ${feed} ${extra}`.trim() }, text);
}

export interface Prefs {
  trains: boolean;
  kl: boolean;
  feeder: boolean;
  trails: boolean;
  buildings: boolean;
}

export const DEFAULT_PREFS: Prefs = { trains: true, kl: true, feeder: true, trails: true, buildings: true };

export interface UiHandlers {
  onPrefs(p: Prefs): void;
  onMode(m: LightMode): void;
  onLine(lineId: string | null): void;
  onBunch(b: Bunch): void;
  onReliabilityRow(r: ReliabilityRoute): void;
  onTour(): void;
}

export interface CardAction {
  id: string;
  label: string;
  icon: IconName;
  pressed?: boolean;
  onClick: () => void;
}

export interface CardHeader {
  badge: HTMLElement;
  title: string;
  subtitle: string;
  tag: { text: string; live: boolean };
  actions: CardAction[];
  onClose: () => void;
}

export interface TimelineStop {
  name: string;
  when: string;
}

export interface CardBody {
  timeline?: {
    color: string;
    /** The stop last passed (or the one the vehicle is at). */
    from: TimelineStop & { at: boolean };
    ahead: TimelineStop[];
    /** 0-1 between `from` and the first stop ahead. */
    progress: number;
  };
  stats: [string, string][];
  warn?: string;
  note?: string;
}

export interface LineRow {
  line: RailLine;
  trains: number;
  /** Minutes between trains now, 0 if not running. */
  headway: number;
  /** For lines run by buses (Sunway BRT): live buses instead of trains. */
  liveBuses?: number;
}

export interface BusSummary {
  feed: FeedKey;
  name: string;
  buses: number;
  routes: number;
}

const fmtMin = (m: number) => (m < 10 ? m.toFixed(1).replace(/\.0$/, '') : Math.round(m).toString());

/** "+2.2", "−0.4" or "0" minutes. */
function signedMin(v: number): string {
  const text = fmtMin(Math.abs(v));
  if (text === '0') return '0';
  return (v > 0 ? '+' : '−') + text;
}

/** Numbers that roll to their new value instead of jumping. */
class Counter {
  private shown = NaN;
  private target = NaN;
  private from = 0;
  private start = 0;
  constructor(private el: HTMLElement) {}

  set(value: number): void {
    if (value === this.target) return;
    if (Number.isNaN(this.shown) || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.shown = this.target = value;
      this.el.textContent = String(value);
      return;
    }
    this.from = this.shown;
    this.target = value;
    this.start = performance.now();
    const step = (now: number) => {
      const f = Math.min(1, (now - this.start) / 700);
      const e = 1 - (1 - f) ** 3;
      this.shown = Math.round(this.from + (this.target - this.from) * e);
      this.el.textContent = String(this.shown);
      if (f < 1 && this.target === value) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

export class Ui {
  private prefs: Prefs;
  private counters: Record<'trains' | 'kl' | 'feeder' | 'bunch', Counter>;
  private railButtons = new Map<string, HTMLButtonElement>();
  private lineRows = new Map<string, { button: HTMLButtonElement; meta: HTMLElement }>();
  private railMeta = new Map<string, HTMLElement>();
  private busSummaryEl = h('ul', { class: 'rows' });
  private cardEl = byId('card');
  private cardBodyEl: HTMLElement | null = null;
  private cardActions = new Map<string, HTMLButtonElement>();
  private timelineKey = '';
  private timelineEls: { vehicle: HTMLElement; whens: HTMLElement[]; list: HTMLElement } | null = null;
  private relSort: 'worst' | 'route' | 'wait' | 'bunched' = 'worst';
  private relShowLow = false;
  private relData: ReliabilityJson | null = null;
  private lastBunchKey = '';
  private activeLine: string | null = null;

  constructor(
    private handlers: UiHandlers,
    mode: LightMode,
    prefs: Prefs,
  ) {
    this.prefs = { ...prefs };
    document.querySelectorAll<HTMLElement>('[data-icon]').forEach((el) => el.replaceWith(icon(el.dataset.icon as IconName)));
    this.counters = {
      trains: new Counter(byId('n-trains')),
      kl: new Counter(byId('n-kl')),
      feeder: new Counter(byId('n-feeder')),
      bunch: new Counter(byId('n-bunch')),
    };

    // Lighting
    document.querySelectorAll<HTMLButtonElement>('.seg button').forEach((b) =>
      b.addEventListener('click', () => this.chooseMode(b.dataset.mode as LightMode)),
    );
    byId('btn-mode').addEventListener('click', () => this.cycleMode());
    this.setMode(mode);

    // Layers popover
    const pop = byId('layers');
    const layersBtn = byId('btn-layers');
    layersBtn.addEventListener('click', (e) => {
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
        handlers.onPrefs({ ...this.prefs });
      });
    });

    // Tour, insights, bunching
    byId('btn-tour').addEventListener('click', () => handlers.onTour());
    byId('btn-insights').addEventListener('click', () => this.toggleSheet());
    byId('sheet-close').addEventListener('click', () => this.toggleSheet(false));
    byId('btn-bunch').addEventListener('click', () => this.toggleSheet(true, 'bunching'));
    document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) =>
      b.addEventListener('click', () => this.showTab(b.dataset.tab!)),
    );
  }

  // ---------- modes and layers ----------

  private modeNow: LightMode = 'auto';

  private chooseMode(m: LightMode): void {
    this.setMode(m);
    this.handlers.onMode(m);
  }

  cycleMode(): void {
    const order: LightMode[] = ['auto', 'day', 'night'];
    this.chooseMode(order[(order.indexOf(this.modeNow) + 1) % order.length]);
  }

  setMode(mode: LightMode): void {
    this.modeNow = mode;
    document.querySelectorAll<HTMLButtonElement>('.seg button').forEach((b) =>
      b.setAttribute('aria-checked', String(b.dataset.mode === mode)),
    );
    const cycle = byId('btn-mode');
    cycle.replaceChildren(icon(mode === 'day' ? 'sun' : mode === 'night' ? 'moon' : 'auto'));
    cycle.title = `Lighting: ${mode === 'auto' ? 'follows the sun' : mode} (L)`;
  }

  toggleLayers(open?: boolean): void {
    const pop = byId('layers');
    const show = open ?? pop.hidden;
    pop.hidden = !show;
    byId('btn-layers').setAttribute('aria-expanded', String(show));
  }

  setTheme(light: boolean, sky: { sky: string; horizon: string }): void {
    document.body.dataset.theme = light ? 'light' : 'dark';
    document.body.style.setProperty('--sky', sky.sky);
    document.body.style.setProperty('--horizon', sky.horizon);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', light ? '#f1f0ec' : '#070b14');
  }

  doneLoading(): void {
    byId('loading').classList.add('done');
  }

  fail(message: string): void {
    const el = byId('loading');
    el.classList.remove('done');
    byId('loading-text').textContent = message;
  }

  // ---------- clock, live status, counts ----------

  setClock(nowMs: number): void {
    const t = formatKlTime(nowMs);
    byId('clock-hm').textContent = t.slice(0, 5);
    byId('clock-s').textContent = t.slice(6);
  }

  setStatus(status: Record<FeedKey, FeedStatus>, nowMs: number): void {
    const oks = (['kl', 'feeder'] as FeedKey[]).map((f) => status[f]).filter((s) => s.lastOk);
    const live = byId('live');
    const text = byId('status-text');
    const fresh = oks.some((s) => s.ok && nowMs / 1000 - s.headerTs < 180);
    live.classList.toggle('on', fresh);
    live.classList.toggle('warn', !fresh && oks.length > 0);
    if (!oks.length) {
      const err = status.kl.error || status.feeder.error;
      text.textContent = err ? `Live feed: ${err}` : 'Connecting to the live feed…';
      return;
    }
    const newest = Math.max(...oks.map((s) => s.headerTs));
    const retrying = (['kl', 'feeder'] as FeedKey[]).some((f) => status[f].error);
    text.textContent = `${formatKlDate(nowMs)} · buses updated ${formatAgo(nowMs / 1000 - newest)}${retrying ? ' · retrying' : ''}`;
  }

  /** A ripple on the live dot whenever fresh bus positions arrive. */
  pulseLive(): void {
    const live = byId('live');
    live.classList.remove('ping');
    void live.offsetWidth;
    live.classList.add('ping');
  }

  setCounts(trains: number, kl: number, feeder: number, byLine: { color: string; count: number }[]): void {
    this.counters.trains.set(trains);
    this.counters.kl.set(kl);
    this.counters.feeder.set(feeder);
    const dna = byId('dna');
    if (dna.children.length !== byLine.length) {
      dna.replaceChildren(...byLine.map((l) => h('i', { style: `background:${l.color}` })));
    }
    byLine.forEach((l, i) => ((dna.children[i] as HTMLElement).style.flexGrow = String(Math.max(0.001, l.count))));
  }

  // ---------- lines ----------

  setLines(lines: RailLine[]): void {
    const rail = byId('rail');
    rail.replaceChildren();
    const list = h('ul', { class: 'rows' });
    for (const line of lines) {
      const meta = h('span', {}, '');
      const b = h(
        'button',
        {
          type: 'button',
          'aria-pressed': 'false',
          'aria-label': line.name,
          onclick: () => this.handlers.onLine(this.activeLine === line.id ? null : line.id),
        },
        badge(line.badge, line.hex, line.ink, 'glow'),
        h('span', { class: 'meta' }, h('b', {}, line.name), meta),
      );
      this.railButtons.set(line.id, b);
      this.railMeta.set(line.id, meta);
      rail.append(b);

      const rowMeta = h('span', {}, '');
      const row = h(
        'button',
        {
          type: 'button',
          'aria-pressed': 'false',
          onclick: () => {
            this.handlers.onLine(this.activeLine === line.id ? null : line.id);
            if (window.innerWidth <= 760) this.toggleSheet(false);
          },
        },
        badge(line.badge, line.hex, line.ink, 'glow'),
        h('span', { class: 'row-main' }, h('b', {}, line.name), rowMeta),
        h('span', { class: 'row-end' }, icon('chevron', 16)),
      );
      this.lineRows.set(line.id, { button: row, meta: rowMeta });
      list.append(h('li', {}, row));
    }
    const tab = byId('tab-lines');
    tab.replaceChildren(h('h3', { class: 'section-title' }, 'Rail lines'), list, h('h3', { class: 'section-title' }, 'Buses'), this.busSummaryEl);
  }

  setLineStats(rows: LineRow[], buses: BusSummary[]): void {
    for (const r of rows) {
      let text: string;
      if (r.liveBuses !== undefined) text = r.liveBuses ? `${r.liveBuses} live buses · every ${fmtMin(r.headway)} min` : 'No buses right now';
      else if (!r.trains && !r.headway) text = 'Not running now';
      else text = `${r.trains} trains${r.headway ? ` · every ${fmtMin(r.headway)} min` : ''}`;
      const railMeta = this.railMeta.get(r.line.id);
      if (railMeta && railMeta.textContent !== text) railMeta.textContent = text;
      const row = this.lineRows.get(r.line.id);
      if (row && row.meta.textContent !== text) row.meta.textContent = text;
    }
    const key = buses.map((b) => `${b.buses}/${b.routes}`).join(',');
    if (this.busSummaryEl.dataset.key !== key) {
      this.busSummaryEl.dataset.key = key;
      this.busSummaryEl.replaceChildren(
        ...buses.map((b) =>
          h(
            'li',
            { class: 'static' },
            routeBadge(b.feed === 'kl' ? 'KL' : 'MRT', b.feed),
            h('span', { class: 'row-main' }, h('b', {}, b.name), h('span', {}, `${b.buses} buses on ${b.routes} routes, live GPS`)),
            h('span', { class: 'row-end' }, ''),
          ),
        ),
      );
    }
  }

  setLineActive(lineId: string | null): void {
    this.activeLine = lineId;
    for (const [id, b] of this.railButtons) b.setAttribute('aria-pressed', String(id === lineId));
    for (const [id, r] of this.lineRows) r.button.setAttribute('aria-pressed', String(id === lineId));
  }

  // ---------- top pill ----------

  private pillKey = '';

  showPill(content: { lead?: HTMLElement; title: string; detail?: string; rec?: boolean; onClose: () => void } | null): void {
    const pill = byId('pill-top');
    if (!content) {
      pill.hidden = true;
      this.pillKey = '';
      return;
    }
    // Rebuild only when the text changes, so a click on the close button is never lost.
    const key = [content.rec, content.lead?.textContent, content.lead?.style.cssText, content.title, content.detail].join('|');
    if (key === this.pillKey && !pill.hidden) return;
    this.pillKey = key;
    pill.replaceChildren(
      ...(content.rec ? [h('i', { class: 'rec' })] : []),
      ...(content.lead ? [content.lead] : []),
      h('span', { class: 'pill-text' }, h('b', {}, content.title), content.detail ? h('span', {}, ` · ${content.detail}`) : ''),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onclick: content.onClose }, icon('close', 16)),
    );
    pill.hidden = false;
  }

  setTour(on: boolean): void {
    const b = byId('btn-tour');
    b.setAttribute('aria-pressed', String(on));
    b.replaceChildren(icon(on ? 'pause' : 'play'), h('span', { class: 'tb-label' }, on ? 'Touring' : 'Tour'));
  }

  // ---------- bunching ----------

  setBunches(bunches: Bunch[]): void {
    const n = bunches.length;
    this.counters.bunch.set(n);
    byId('btn-bunch').classList.toggle('hot', n > 0);
    byId('tb-badge').textContent = n ? String(n) : '';
    const tabCount = byId('tab-bunch');
    tabCount.textContent = String(n);
    tabCount.classList.toggle('hot', n > 0);
    const key = bunches.map((b) => `${b.id}:${b.gapM}`).join(',');
    if (key === this.lastBunchKey) return;
    this.lastBunchKey = key;
    const list = byId('bunch-list');
    list.replaceChildren();
    if (!n) {
      list.append(h('li', { class: 'empty' }, h('b', {}, 'No bunched buses right now'), 'Every bus is a healthy distance from the next one.'));
      return;
    }
    for (const b of bunches) {
      const sched = b.scheduledMin ? `due every ${fmtMin(b.scheduledMin)} min` : 'no trips scheduled this hour';
      const bar = h('span', { class: 'gap-bar' });
      b.buses.forEach((_, i) => {
        if (i) bar.append(h('em', { style: `width:${Math.max(6, Math.min(60, b.gapM / 5 / (b.buses.length - 1)))}px` }));
        bar.append(h('i'));
      });
      list.append(
        h(
          'li',
          {},
          h(
            'button',
            { type: 'button', onclick: () => this.handlers.onBunch(b) },
            routeBadge(b.route.short, b.route.feed),
            h(
              'span',
              { class: 'row-main' },
              h('b', {}, `${b.buses.length} buses ${b.gapM} m apart`),
              h('span', {}, b.near ? `near ${b.near} · ${sched}` : sched),
              bar,
            ),
            h('span', { class: 'row-end' }, icon('chevron', 16)),
          ),
        ),
      );
    }
  }

  // ---------- reliability ----------

  setReliability(data: ReliabilityJson | null): void {
    this.relData = data;
    this.renderReliability();
  }

  private renderReliability(): void {
    const root = byId('reliability');
    root.replaceChildren();
    const data = this.relData;
    if (!data || data.routes.length === 0) {
      root.append(
        h(
          'div',
          { class: 'empty' },
          h('b', {}, 'No reliability data yet'),
          'Recording the live feed for a few weeks builds this table. See the README for the collector.',
        ),
      );
      return;
    }
    const from = Date.parse(data.window.from);
    const to = Date.parse(data.window.to);
    root.append(
      h(
        'p',
        { class: 'rel-meta' },
        'How long people really wait compared with the timetable, from ',
        h('b', {}, `${fmtMin(data.window.hours)} h`),
        ` of recordings (${formatKlDate(from)} ${formatKlTime(from, false)} – ${formatKlDate(to)} ${formatKlTime(to, false)}).`,
        data.window.hours < 24 ? ' A small sample, so treat it as a demo.' : '',
      ),
    );
    const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Sort' });
    const sorts: [typeof this.relSort, string][] = [
      ['worst', 'Worst first'],
      ['wait', 'Extra wait'],
      ['bunched', 'Bunched'],
      ['route', 'Route'],
    ];
    for (const [key, label] of sorts) {
      chips.append(
        h(
          'button',
          {
            type: 'button',
            class: 'chip',
            'aria-pressed': String(this.relSort === key),
            onclick: () => {
              this.relSort = key;
              this.renderReliability();
            },
          },
          label,
        ),
      );
    }
    root.append(
      chips,
      h(
        'p',
        { class: 'legend-line' },
        h('span', {}, h('i', { class: 'l-actual' }), 'recorded gap'),
        h('span', {}, h('i', { class: 'l-promised' }), 'timetable gap'),
      ),
    );
    const ratio = (r: ReliabilityRoute) => (r.promisedMin ? r.actualMin / r.promisedMin : 0);
    const rows = data.routes
      .filter((r) => this.relShowLow || r.gaps >= data.minGaps)
      .slice()
      .sort((a, b) => {
        switch (this.relSort) {
          case 'route':
            return a.short.localeCompare(b.short, undefined, { numeric: true });
          case 'wait':
            return b.ewtMin - a.ewtMin;
          case 'bunched':
            return b.bunchedPct - a.bunchedPct;
          default:
            return ratio(b) - ratio(a);
        }
      });
    const scale = Math.max(1, ...rows.map((r) => Math.max(r.actualMin, r.promisedMin))) * 1.05;
    const list = h('ul', { class: 'rows' });
    for (const r of rows) {
      const q = ratio(r);
      const cls = q >= 1.5 ? 'bad' : q <= 1.15 ? 'ok' : '';
      const bars = h(
        'span',
        { class: 'rel-bars' },
        h('i', { class: `actual ${cls}`, style: `width:${(100 * r.actualMin) / scale}%` }),
        h('i', { class: 'promised', style: `left:${(100 * r.promisedMin) / scale}%` }),
      );
      list.append(
        h(
          'li',
          { class: `rel-row${r.gaps < data.minGaps ? ' low' : ''}` },
          h(
            'button',
            {
              type: 'button',
              title: `${r.long} · ${r.gaps} gaps measured at ${r.timingPoints} stops`,
              onclick: () => this.handlers.onReliabilityRow(r),
            },
            routeBadge(r.short, r.feed),
            h(
              'span',
              { class: 'row-main' },
              h(
                'span',
                {},
                `${fmtMin(r.actualMin)} min apart · due every ${fmtMin(r.promisedMin)}${r.bunchedPct >= 1 ? ` · ${Math.round(r.bunchedPct)}% bunched` : ''}`,
              ),
              bars,
            ),
            h(
              'span',
              { class: 'rel-ratio' },
              h('b', { class: cls }, signedMin(r.ewtMin)),
              h('span', {}, 'min wait'),
            ),
          ),
        ),
      );
    }
    root.append(list);
    if (!rows.length) root.append(h('p', { class: 'empty' }, 'No route has enough data yet.'));
    const toggle = h('input', { type: 'checkbox', checked: this.relShowLow }) as HTMLInputElement;
    toggle.addEventListener('change', () => {
      this.relShowLow = toggle.checked;
      this.renderReliability();
    });
    root.append(
      h('label', { class: 'small-toggle' }, toggle, `Include routes with fewer than ${data.minGaps} measured gaps`),
      h('p', { class: 'method' }, data.method),
    );
  }

  // ---------- sheet ----------

  toggleSheet(open?: boolean, tab?: string): void {
    const show = open ?? !document.body.classList.contains('sheet-open');
    document.body.classList.toggle('sheet-open', show);
    byId('sheet').setAttribute('aria-hidden', String(!show));
    byId('btn-insights').setAttribute('aria-expanded', String(show));
    if (tab) this.showTab(tab);
  }

  showTab(tab: string): void {
    document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) =>
      b.setAttribute('aria-selected', String(b.dataset.tab === tab)),
    );
    document.querySelectorAll<HTMLElement>('.tab').forEach((s) => (s.hidden = s.dataset.tab !== tab));
  }

  get sheetOpen(): boolean {
    return document.body.classList.contains('sheet-open');
  }

  // ---------- selection card ----------

  openCard(head: CardHeader): void {
    this.cardActions.clear();
    this.timelineKey = '';
    this.timelineEls = null;
    const actions = head.actions.map((a) => {
      const b = h(
        'button',
        { type: 'button', class: 'btn', 'aria-pressed': a.pressed === undefined ? undefined : String(a.pressed), onclick: a.onClick },
        icon(a.icon, 16),
        a.label,
      );
      this.cardActions.set(a.id, b);
      return b;
    });
    const body = h('div');
    this.cardBodyEl = body;
    this.cardEl.replaceChildren(
      h(
        'div',
        { class: 'card-head' },
        head.badge,
        h(
          'div',
          {},
          h('p', { class: 'card-title' }, head.title),
          h('p', { class: 'card-sub' }, head.subtitle),
          h('span', { class: `tag${head.tag.live ? ' live' : ''}` }, h('i'), head.tag.text),
        ),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onclick: head.onClose }, icon('close', 18)),
      ),
      body,
      ...(actions.length ? [h('div', { class: 'card-actions' }, ...actions)] : []),
    );
    this.cardEl.hidden = false;
    document.body.classList.add('card-open');
  }

  updateCard(body: CardBody): void {
    if (!this.cardBodyEl) return;
    const parts: Node[] = [];
    const tl = body.timeline;
    if (tl) {
      const key = [tl.from.name, tl.from.at, ...tl.ahead.map((s) => s.name)].join('|');
      if (key !== this.timelineKey || !this.timelineEls) {
        this.timelineKey = key;
        const whens: HTMLElement[] = [];
        const list = h('ol', { class: 'timeline' });
        list.style.setProperty('--c', tl.color);
        const row = (s: TimelineStop, cls: string) => {
          const when = h('span', { class: 'when' }, s.when);
          whens.push(when);
          return h('li', { class: cls }, h('span', { class: 'stop-name' }, s.name), when);
        };
        list.append(row(tl.from, tl.from.at ? 'next' : 'past'));
        tl.ahead.forEach((s, i) => list.append(row(s, i === 0 && !tl.from.at ? 'next' : '')));
        const vehicle = h('i', { class: 'vehicle' });
        list.append(vehicle);
        this.timelineEls = { vehicle, whens, list };
      }
      const els = this.timelineEls;
      [tl.from, ...tl.ahead].forEach((s, i) => {
        if (els.whens[i] && els.whens[i].textContent !== s.when) els.whens[i].textContent = s.when;
      });
      // Rows are 30 px tall; the marker slides between the first two dots.
      els.vehicle.style.top = `${15 + 30 * (tl.from.at ? 0 : tl.progress)}px`;
      parts.push(els.list);
    }
    const stats = h('dl', { class: 'stats3' }, ...body.stats.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v))));
    parts.push(stats);
    if (body.warn) parts.push(h('p', { class: 'warn' }, icon('alert', 16), body.warn));
    if (body.note) parts.push(h('p', { class: 'note' }, body.note));
    this.cardBodyEl.replaceChildren(...parts);
  }

  setCardAction(id: string, pressed: boolean): void {
    this.cardActions.get(id)?.setAttribute('aria-pressed', String(pressed));
  }

  closeCard(): void {
    this.cardEl.hidden = true;
    this.cardBodyEl = null;
    this.timelineEls = null;
    document.body.classList.remove('card-open');
  }

  // ---------- tooltip ----------

  showTooltip(x: number, y: number, lead: HTMLElement, text: string, detail: string): void {
    const el = byId('tooltip');
    el.replaceChildren(lead, h('b', {}, text), detail ? h('span', {}, detail) : '');
    const flip = x > window.innerWidth - 280;
    el.style.left = `${flip ? x - 260 : x}px`;
    el.style.top = `${y}px`;
    el.hidden = false;
  }

  hideTooltip(): void {
    byId('tooltip').hidden = true;
  }
}
