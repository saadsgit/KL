// DOM panels. Text that comes from the live feed is always inserted as text nodes, never HTML.

import type { Bunch, FeedStatus } from './buses';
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

export interface Visibility {
  trains: boolean;
  kl: boolean;
  feeder: boolean;
  buildings: boolean;
}

export interface UiHandlers {
  onLayers(v: Visibility): void;
  onMode(m: LightMode): void;
  onLegend(lineId: string | null): void;
  onBunch(b: Bunch): void;
  onReliabilityRow(r: ReliabilityRoute): void;
}

export interface CardAction {
  label: string;
  pressed?: boolean;
  onClick: () => void;
}

export interface CardSpec {
  color: string;
  title: string;
  pill?: { text: string; feed: FeedKey };
  subtitle: string;
  actions: CardAction[];
  onClose: () => void;
}

export interface CardBody {
  rows: [string, string][];
  note?: string;
  warn?: string;
}

const fmtMin = (m: number) => (m < 10 ? m.toFixed(1) : Math.round(m).toString());

export class Ui {
  private legendButtons = new Map<string, HTMLButtonElement>();
  private cardEl = byId('card');
  private cardBody: HTMLElement | null = null;
  private cardButtons: HTMLButtonElement[] = [];
  private relSort: { key: keyof ReliabilityRoute | 'ratio'; desc: boolean } = { key: 'ratio', desc: true };
  private relShowLow = false;
  private relData: ReliabilityJson | null = null;
  private lastBunchIds = '';

  constructor(
    private handlers: UiHandlers,
    mode: LightMode,
  ) {
    const vis = (): Visibility => ({
      trains: byId<HTMLInputElement>('show-trains').checked,
      kl: byId<HTMLInputElement>('show-kl').checked,
      feeder: byId<HTMLInputElement>('show-feeder').checked,
      buildings: byId<HTMLInputElement>('show-buildings').checked,
    });
    for (const id of ['show-trains', 'show-kl', 'show-feeder', 'show-buildings']) {
      byId(id).addEventListener('change', () => handlers.onLayers(vis()));
    }
    document.querySelectorAll<HTMLButtonElement>('.segmented button').forEach((b) =>
      b.addEventListener('click', () => {
        const m = b.dataset.mode as LightMode;
        this.setMode(m);
        handlers.onMode(m);
      }),
    );
    this.setMode(mode);
    document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) =>
      b.addEventListener('click', () => this.showTab(b.dataset.tab!)),
    );
    byId('side-toggle').addEventListener('click', () => byId('side').classList.toggle('open'));
    const more = byId('brand-more');
    more.addEventListener('click', () => {
      const open = document.querySelector('.brand')!.classList.toggle('open');
      more.setAttribute('aria-expanded', String(open));
    });
  }

  showTab(tab: string): void {
    document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) =>
      b.setAttribute('aria-selected', String(b.dataset.tab === tab)),
    );
    document.querySelectorAll<HTMLElement>('.tab-body').forEach((s) => s.classList.toggle('hidden', s.dataset.tab !== tab));
  }

  setMode(mode: LightMode): void {
    document.querySelectorAll<HTMLButtonElement>('.segmented button').forEach((b) =>
      b.setAttribute('aria-checked', String(b.dataset.mode === mode)),
    );
  }

  setTheme(light: boolean): void {
    document.body.dataset.theme = light ? 'light' : 'dark';
  }

  doneLoading(): void {
    byId('loading').classList.add('done');
  }

  fail(message: string): void {
    const el = byId('loading');
    el.classList.remove('done');
    el.textContent = message;
  }

  setClock(nowMs: number): void {
    byId('clock-time').textContent = formatKlTime(nowMs);
    byId('clock-date').textContent = `${formatKlDate(nowMs)} · MYT`;
  }

  setStats(trains: number, counts: Record<FeedKey, number>, status: Record<FeedKey, FeedStatus>, nowMs: number): void {
    byId('n-trains').textContent = String(trains);
    let anyOk = false;
    let anyErr = false;
    for (const feed of ['kl', 'feeder'] as FeedKey[]) {
      const st = status[feed];
      byId(`n-${feed}`).textContent = st.lastOk ? String(counts[feed]) : '–';
      let text = 'connecting…';
      if (st.lastOk) text = `updated ${formatAgo(nowMs / 1000 - st.headerTs)}`;
      if (st.error) text = st.lastOk ? `${text} · retrying` : st.error;
      byId(`age-${feed}`).textContent = text;
      anyOk ||= st.ok && nowMs / 1000 - st.headerTs < 180;
      anyErr ||= !!st.error;
    }
    const dot = byId('live-dot');
    dot.classList.toggle('on', anyOk);
    dot.classList.toggle('warn', !anyOk && anyErr);
  }

  setLegend(lines: RailLine[]): void {
    const root = byId('legend');
    root.replaceChildren();
    for (const line of lines) {
      const short = line.name.replace(/ Line$/, '').replace(/^KL /, '');
      const b = h(
        'button',
        {
          type: 'button',
          'aria-pressed': 'false',
          title: `${line.name} (${line.category})${line.liveRoute ? ' · live buses' : ' · timetable'}`,
          onclick: () => this.handlers.onLegend(b.getAttribute('aria-pressed') === 'true' ? null : line.id),
        },
        h('i', { style: `background:${line.hex}` }),
        short,
      );
      this.legendButtons.set(line.id, b);
      root.append(b);
    }
  }

  setLegendActive(lineId: string | null): void {
    for (const [id, b] of this.legendButtons) b.setAttribute('aria-pressed', String(id === lineId));
  }

  setBunches(bunches: Bunch[]): void {
    const badge = byId('n-bunches');
    badge.textContent = String(bunches.length);
    badge.classList.toggle('hot', bunches.length > 0);
    const ids = bunches.map((b) => `${b.id}:${b.gapM}`).join(',');
    if (ids === this.lastBunchIds) return;
    this.lastBunchIds = ids;
    const list = byId('bunch-list');
    list.replaceChildren();
    if (!bunches.length) {
      list.append(h('li', { class: 'empty' }, 'No bunched buses right now.'));
      return;
    }
    for (const b of bunches) {
      const sched = b.scheduledMin ? `scheduled every ${fmtMin(b.scheduledMin)} min` : 'no scheduled trips this hour';
      list.append(
        h(
          'li',
          { onclick: () => this.handlers.onBunch(b) },
          h('span', { class: `route-pill bunch ${b.route.feed}` }, b.route.short),
          h('span', { class: 'line1' }, `${b.buses.length} buses within ${b.gapM} m`),
          h('span', { class: 'line2' }, b.near ? `near ${b.near} · ${sched}` : sched),
        ),
      );
    }
  }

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
        h('p', { class: 'hint' }, 'No reliability data yet.'),
        h(
          'p',
          { class: 'hint' },
          'Run pipeline/collector.py on an always-on machine for a few days, then pipeline/reliability.py. ' +
            'It records every bus position and compares the real gaps between buses with the timetable.',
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
        'Promised gap vs the gap the live feed recorded, from ',
        h('b', {}, `${fmtMin(data.window.hours)} h`),
        ` of data (${formatKlDate(from)} ${formatKlTime(from, false)} – ${formatKlDate(to)} ${formatKlTime(to, false)}).`,
        data.window.hours < 24 ? ' That is a small sample, so treat these as a demo of the method.' : '',
      ),
    );
    const ratio = (r: ReliabilityRoute) => (r.promisedMin ? r.actualMin / r.promisedMin : 0);
    const rows = data.routes
      .filter((r) => this.relShowLow || r.gaps >= data.minGaps)
      .slice()
      .sort((a, b) => {
        const k = this.relSort.key;
        const va = k === 'ratio' ? ratio(a) : (a[k] as number | string);
        const vb = k === 'ratio' ? ratio(b) : (b[k] as number | string);
        const cmp =
          typeof va === 'string' ? va.localeCompare(vb as string, undefined, { numeric: true }) : (va as number) - (vb as number);
        return this.relSort.desc ? -cmp : cmp;
      });
    const header = (label: string, key: keyof ReliabilityRoute | 'ratio', title: string) =>
      h(
        'th',
        {
          title,
          'aria-sort': this.relSort.key === key ? (this.relSort.desc ? 'descending' : 'ascending') : undefined,
          onclick: () => {
            this.relSort = { key, desc: this.relSort.key === key ? !this.relSort.desc : key !== 'short' };
            this.renderReliability();
          },
        },
        label,
      );
    const table = h(
      'table',
      { class: 'rel' },
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          header('Route', 'short', 'Route number'),
          header('Promised', 'promisedMin', 'Average gap between buses in the timetable'),
          header('Actual', 'ratio', 'Average gap between buses the live feed recorded'),
          header('Extra wait', 'ewtMin', 'Excess wait time: how much longer a rider arriving at random waits than the timetable implies'),
          header('Bunched', 'bunchedPct', 'Share of gaps under a quarter of the promised gap'),
        ),
      ),
    );
    const body = h('tbody');
    for (const r of rows) {
      const bad = ratio(r) >= 1.5;
      body.append(
        h(
          'tr',
          {
            class: `row${r.gaps < data.minGaps ? ' low' : ''}`,
            title: `${r.long} · ${r.gaps} gaps measured at ${r.timingPoints} stops, ${r.trips} trips`,
            onclick: () => this.handlers.onReliabilityRow(r),
          },
          h('td', {}, h('span', { class: `route-pill ${r.feed}` }, r.short)),
          h('td', {}, `${fmtMin(r.promisedMin)} min`),
          h('td', { class: bad ? 'worse' : ratio(r) <= 1.15 ? 'fine' : '' }, `${fmtMin(r.actualMin)} min`),
          h('td', {}, `${r.ewtMin >= 0 ? '+' : ''}${fmtMin(r.ewtMin)} min`),
          h('td', {}, `${Math.round(r.bunchedPct)}%`),
        ),
      );
    }
    table.append(body);
    root.append(table);
    if (!rows.length) root.append(h('p', { class: 'empty' }, 'No route has enough data yet.'));
    const toggle = h('input', { type: 'checkbox', checked: this.relShowLow });
    toggle.addEventListener('change', () => {
      this.relShowLow = (toggle as HTMLInputElement).checked;
      this.renderReliability();
    });
    root.append(
      h('label', { class: 'small-toggle' }, toggle, `Show routes with fewer than ${data.minGaps} measured gaps`),
      h('p', { class: 'hint' }, data.method),
    );
  }

  // ---------- selection card ----------

  openCard(spec: CardSpec): void {
    this.cardButtons = [];
    const actions = spec.actions.map((a) => {
      const b = h('button', { type: 'button', class: 'btn', 'aria-pressed': String(!!a.pressed), onclick: a.onClick }, a.label);
      this.cardButtons.push(b);
      return b;
    });
    const body = h('div');
    this.cardBody = body;
    this.cardEl.replaceChildren(
      h(
        'div',
        { class: 'card-head' },
        h('span', { class: 'card-swatch', style: `background:${spec.color}` }),
        h(
          'div',
          { class: 'card-titles' },
          h(
            'div',
            { class: 'card-title' },
            spec.pill ? h('span', { class: `route-pill ${spec.pill.feed}` }, spec.pill.text) : null,
            spec.pill ? ' ' : null,
            spec.title,
          ),
          h('div', { class: 'card-sub' }, spec.subtitle),
        ),
        h('button', { type: 'button', class: 'card-close', 'aria-label': 'Close', onclick: spec.onClose }, '×'),
      ),
      body,
      actions.length ? h('div', { class: 'card-actions' }, ...actions) : '',
    );
    this.cardEl.classList.remove('hidden');
  }

  updateCard(body: CardBody): void {
    if (!this.cardBody) return;
    const parts: Node[] = [h('dl', {}, ...body.rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]))];
    if (body.warn) parts.push(h('p', { class: 'warn' }, body.warn));
    if (body.note) parts.push(h('p', { class: 'note' }, body.note));
    this.cardBody.replaceChildren(...parts);
  }

  setActionPressed(index: number, pressed: boolean): void {
    this.cardButtons[index]?.setAttribute('aria-pressed', String(pressed));
  }

  closeCard(): void {
    this.cardEl.classList.add('hidden');
    this.cardBody = null;
  }

  showTooltip(x: number, y: number, text: string): void {
    const el = byId('tooltip');
    el.textContent = text;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.classList.remove('hidden');
  }

  hideTooltip(): void {
    byId('tooltip').classList.add('hidden');
  }
}
