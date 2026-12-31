// The side panel (a bottom sheet on phones): one place for search, live numbers, lines,
// stations, vehicles, bus routes and insights, with back navigation between them.

import type { Bunch } from './buses';
import { badge, byId, Counter, fmtMin, h, routeBadge, setText, signedMin } from './dom';
import { icon, type IconName } from './icons';
import type { RailLine, Station } from './rail';
import type { SearchHit } from './search';
import { formatKlDate, formatKlTime } from './time';
import type { FeedKey, ReliabilityJson, ReliabilityRoute } from './types';

export type View =
  | { kind: 'home' }
  | { kind: 'line'; id: string }
  | { kind: 'station'; key: string }
  | { kind: 'train'; id: string }
  | { kind: 'bus'; key: string }
  | { kind: 'route'; key: string }
  | { kind: 'bunching' }
  | { kind: 'reliability' }
  | { kind: 'about' };

export type How = 'push' | 'replace' | 'back';

export interface Counts {
  trains: number;
  kl: number;
  feeder: number;
  mix: { color: string; count: number }[];
}

export interface LineRow {
  line: RailLine;
  trains: number;
  /** Minutes between trains now, 0 if the line isn't running. */
  headway: number;
  /** For lines run by buses (Sunway BRT). */
  liveBuses?: number;
}

export interface BusSummary {
  feed: FeedKey;
  name: string;
  buses: number;
  routes: number;
}

export interface TimelineStop {
  name: string;
  when: string;
}

export interface Timeline {
  color: string;
  from: TimelineStop & { at: boolean };
  ahead: TimelineStop[];
  progress: number;
}

export interface LineDetail {
  line: RailLine;
  /** First and last station, in the order the line's stations are listed. */
  ends: [string, string];
  trains: number;
  headway: number;
  hours: string | null;
  liveBuses?: number;
  stations: { key: string; name: string; others: RailLine[]; down: string; up: string }[];
  /** Trains on the strip: position in station rows, and whether they move down the list. */
  markers: { id: string; pos: number; down: boolean; dwelling: boolean }[];
}

export interface StationDetail {
  station: Station;
  arrivals: { line: RailLine; to: string; times: string[] }[];
  note?: string;
}

export interface TrainDetail {
  line: RailLine;
  to: string;
  timeline: Timeline;
  stats: [string, string][];
}

export interface BusDetail {
  feed: FeedKey;
  short: string;
  title: string;
  subtitle: string;
  routeKey: string | null;
  timeline?: Timeline;
  stats: [string, string][];
  bunched: boolean;
}

export interface RouteDetail {
  feed: FeedKey;
  short: string;
  title: string;
  subtitle: string;
  stats: [string, string][];
  note?: string;
  buses: { key: string; plate: string; next: string; speed: string; bunched: boolean }[];
}

export interface PanelHost {
  counts(): Counts;
  lineRows(): LineRow[];
  busSummary(): BusSummary[];
  bunches(): Bunch[];
  /** undefined while still loading. */
  reliability(): ReliabilityJson | null | undefined;
  line(id: string): LineDetail | null;
  station(key: string): StationDetail | null;
  train(id: string): TrainDetail | null;
  bus(key: string): BusDetail | null;
  route(key: string): RouteDetail | null;
  search(query: string): SearchHit[];
  following(): boolean;
  /** The panel now shows `view`. `fly` asks the map to move to it. */
  viewChanged(view: View, how: How, fly: boolean): void;
  follow(on: boolean): void;
  showOnMap(view: View): void;
  rideLine(id: string): void;
  /** Light up one line on the map while the pointer is over it in a list (null when it leaves). */
  preview(lineId: string | null): void;
}

interface Mounted {
  el: HTMLElement;
  title: string;
  update?: () => void;
  /** Colour the panel takes on for this view, e.g. the line's colour. */
  accent?: string;
}

const FEED_ACCENT: Record<FeedKey, string> = { kl: '#38bdf8', feeder: '#c084fc' };
/** Accent for views without a colour of their own. */
const NEUTRAL_ACCENT = '#7dd3fc';
const canHover = () => matchMedia('(hover: hover) and (pointer: fine)').matches;

const ROW = 44; // px per station row in a line diagram; kept in sync with --row in styles.css
const isVehicle = (v: View) => v.kind === 'train' || v.kind === 'bus';
const sameView = (a: View, b: View) => JSON.stringify(a) === JSON.stringify(b);
const phone = () => matchMedia('(max-width: 760px)').matches;

// ---------- small shared pieces ----------

function row(
  attrs: { onclick?: () => void; cls?: string; hover?: (on: boolean) => void },
  lead: Node,
  title: string | Node,
  sub: string | Node,
  end?: Node | string,
) {
  const main = h('span', { class: 'row-main' }, h('b', {}, title), typeof sub === 'string' ? h('span', {}, sub) : sub);
  const tail = h('span', { class: 'row-end' }, end ?? (attrs.onclick ? icon('chevron', 16) : ''));
  const inner = attrs.onclick
    ? h('button', { type: 'button', class: `row ${attrs.cls ?? ''}`.trim(), onclick: attrs.onclick }, lead, main, tail)
    : h('div', { class: `row static ${attrs.cls ?? ''}`.trim() }, lead, main, tail);
  const hover = attrs.hover;
  if (hover && canHover()) {
    inner.addEventListener('mouseenter', () => hover(true));
    inner.addEventListener('mouseleave', () => hover(false));
    inner.addEventListener('focus', () => hover(true));
    inner.addEventListener('blur', () => hover(false));
  }
  return { li: h('li', {}, inner), main, tail };
}

function section(title: string, extra?: Node) {
  return h('h3', { class: 'section' }, h('span', {}, title), extra ?? '');
}

function button(label: string, ico: IconName, onclick: () => void, cls = '') {
  return h('button', { type: 'button', class: `btn ${cls}`.trim(), onclick }, icon(ico, 16), label);
}

function head(lead: Node, title: string, sub: string, tag?: { text: string; live: boolean }) {
  return h(
    'header',
    { class: 'view-head' },
    lead,
    h(
      'div',
      { class: 'view-titles' },
      h('h2', {}, title),
      h('p', {}, sub),
      tag ? h('span', { class: `tag${tag.live ? ' live' : ''}` }, h('i'), tag.text) : '',
    ),
  );
}

class StatsGrid {
  el = h('dl', { class: 'stats' });
  private cells: { dt: HTMLElement; dd: HTMLElement }[] = [];

  update(stats: [string, string][]): void {
    if (this.cells.length !== stats.length) {
      this.cells = stats.map(() => ({ dt: h('dt'), dd: h('dd') }));
      this.el.replaceChildren(...this.cells.map((c) => h('div', {}, c.dt, c.dd)));
    }
    stats.forEach(([k, v], i) => {
      setText(this.cells[i].dt, k);
      setText(this.cells[i].dd, v);
    });
  }
}

/** Where a vehicle is between stops, with a marker that slides from one stop to the next. */
class TimelineView {
  el = h('ol', { class: 'timeline' });
  private key = '';
  private whens: HTMLElement[] = [];
  private marker = h('i', { class: 'marker' });

  update(tl: Timeline | undefined): void {
    this.el.hidden = !tl;
    if (!tl) return;
    const key = [tl.from.name, tl.from.at, ...tl.ahead.map((s) => s.name)].join('|');
    if (key !== this.key) {
      this.key = key;
      this.whens = [];
      this.el.style.setProperty('--c', tl.color);
      const item = (s: TimelineStop, cls: string) => {
        const when = h('span', { class: 'when' }, s.when);
        this.whens.push(when);
        return h('li', { class: cls }, h('span', { class: 'stop' }, s.name), when);
      };
      this.el.replaceChildren(
        item(tl.from, tl.from.at ? 'next' : 'past'),
        ...tl.ahead.map((s, i) => item(s, i === 0 && !tl.from.at ? 'next' : '')),
        this.marker,
      );
    }
    [tl.from, ...tl.ahead].forEach((s, i) => this.whens[i] && setText(this.whens[i], s.when));
    this.marker.style.top = `${16 + 32 * (tl.from.at ? 0 : tl.progress)}px`;
  }
}

function lineMeta(r: LineRow): string {
  if (r.liveBuses !== undefined) return r.liveBuses ? `${r.liveBuses} live buses · every ${fmtMin(r.headway)} min` : 'No buses right now';
  if (!r.trains && !r.headway) return 'Not running now';
  return `${r.trains} trains${r.headway ? ` · every ${fmtMin(r.headway)} min` : ''}`;
}

// ---------- views ----------

function homeView(host: PanelHost, panel: Panel): Mounted {
  const n = { trains: h('b'), kl: h('b'), feeder: h('b') };
  const counters = { trains: new Counter(n.trains), kl: new Counter(n.kl), feeder: new Counter(n.feeder) };
  const tile = (ico: IconName, value: HTMLElement, label: string, sub: string, cls: string) =>
    h('div', { class: `tile ${cls}` }, h('span', { class: 'tile-top' }, icon(ico, 16), h('span', {}, label)), value, h('small', {}, sub));
  const mix = h('div', { class: 'mix', 'aria-hidden': 'true' });
  const alertText = h('span', { class: 'row-main' }, h('b'), h('span'));
  const alertIcon = h('span', { class: 'alert-ico' }, icon('alert', 18));
  const alert = h(
    'button',
    { type: 'button', class: 'alert', onclick: () => panel.show({ kind: 'bunching' }) },
    alertIcon,
    alertText,
    icon('chevron', 16),
  );
  let calm: boolean | null = null;

  const lineList = h('ul', { class: 'rows' });
  const metas = new Map<string, HTMLElement>();
  for (const r of host.lineRows()) {
    const { li, main } = row(
      {
        onclick: () => panel.show({ kind: 'line', id: r.line.id }, { fly: true }),
        hover: (on) => host.preview(on ? r.line.id : null),
      },
      badge(r.line.badge, r.line.hex, r.line.ink, 'glow'),
      r.line.name,
      lineMeta(r),
    );
    metas.set(r.line.id, main.lastElementChild as HTMLElement);
    lineList.append(li);
  }
  const busList = h('ul', { class: 'rows' });
  const more = h(
    'ul',
    { class: 'rows' },
    row({ onclick: () => panel.show({ kind: 'reliability' }) }, h('span', { class: 'row-ico' }, icon('chart')), 'Reliability', 'How long people really wait for each bus route').li,
    row({ onclick: () => panel.show({ kind: 'about' }) }, h('span', { class: 'row-ico' }, icon('info')), 'About this map', 'Where the data comes from, shortcuts').li,
  );

  const el = h(
    'div',
    { class: 'view home' },
    section('Right now'),
    h(
      'div',
      { class: 'tiles' },
      tile('train', n.trains, 'Trains', 'timetable', 'trains'),
      tile('bus', n.kl, 'Rapid KL', 'live GPS', 'kl'),
      tile('bus', n.feeder, 'MRT feeder', 'live GPS', 'feeder'),
    ),
    mix,
    alert,
    section('Rail lines'),
    lineList,
    section('Buses'),
    busList,
    section('More'),
    more,
    h(
      'p',
      { class: 'fineprint' },
      'Live buses from data.gov.my (Prasarana, CC BY 4.0). Trains are placed from the timetable. Map © OpenStreetMap contributors.',
    ),
  );

  let busKey = '';
  const update = () => {
    const c = host.counts();
    counters.trains.set(c.trains);
    counters.kl.set(c.kl);
    counters.feeder.set(c.feeder);
    if (mix.children.length !== c.mix.length) mix.replaceChildren(...c.mix.map((m) => h('i', { style: `background:${m.color}` })));
    c.mix.forEach((m, i) => ((mix.children[i] as HTMLElement).style.flexGrow = String(Math.max(0.001, m.count))));
    const bunches = host.bunches().length;
    if (calm !== (bunches === 0)) {
      calm = bunches === 0;
      alert.classList.toggle('calm', calm);
      alertIcon.replaceChildren(icon(calm ? 'check' : 'alert', 18));
    }
    setText(alertText.children[0], bunches ? `${bunches} bunched ${bunches === 1 ? 'pair' : 'groups'} of buses` : 'No bunched buses');
    setText(alertText.children[1], bunches ? 'Buses on one route running nose to tail' : 'Every bus is a healthy gap from the next');
    for (const r of host.lineRows()) {
      const m = metas.get(r.line.id);
      if (m) setText(m, lineMeta(r));
    }
    const buses = host.busSummary();
    const key = buses.map((b) => `${b.buses}/${b.routes}`).join(',');
    if (key !== busKey) {
      busKey = key;
      busList.replaceChildren(
        ...buses.map(
          (b) => row({}, routeBadge(b.feed === 'kl' ? 'KL' : 'MRT', b.feed), b.name, `${b.buses} buses on ${b.routes} routes, live GPS`).li,
        ),
      );
    }
  };
  update();
  return { el, title: '', update };
}

function lineView(host: PanelHost, panel: Panel, id: string): Mounted {
  const d = host.line(id);
  if (!d) return missing('This line');
  const { line } = d;
  const view: View = { kind: 'line', id };
  const chips = h('div', { class: 'chips' });
  const strip = h('div', { class: 'strip' });
  strip.style.setProperty('--c', line.hex);
  const markersEl = h('div', { class: 'strip-markers' });
  const etas: { down: HTMLElement; up: HTMLElement }[] = [];
  d.stations.forEach((s, i) => {
    const down = h('span', { class: 'eta' });
    const up = h('span', { class: 'eta' });
    etas.push({ down, up });
    const ends = i === 0 ? ' first' : i === d.stations.length - 1 ? ' last' : '';
    strip.append(
      h(
        'button',
        { type: 'button', class: `strip-row${s.others.length ? ' interchange' : ''}${ends}`, onclick: () => panel.show({ kind: 'station', key: s.key }, { fly: true }) },
        h('span', { class: 'strip-dot' }),
        h('span', { class: 'strip-name' }, h('b', {}, s.name), ...s.others.map((o) => badge(o.badge, o.hex, o.ink, 'mini'))),
        down,
        up,
      ),
    );
  });
  strip.append(markersEl);
  const markerEls = new Map<string, HTMLElement>();
  const ride = line.liveRoute ? null : button('Ride a train', 'play', () => host.rideLine(id), 'primary');

  const el = h(
    'div',
    { class: 'view line' },
    head(badge(line.badge, line.hex, line.ink, 'xl glow'), line.name, `${d.ends[0]} – ${d.ends[1]}`),
    chips,
    h('div', { class: 'actions' }, ride ?? '', button('Show on map', 'locate', () => host.showOnMap(view))),
    section('Live line'),
    line.liveRoute
      ? h('p', { class: 'fineprint' }, 'This line is run by buses, which are shown live on the map.')
      : h(
          'div',
          { class: 'strip-cols' },
          h('span', {}, 'Next train'),
          h('span', { title: `Towards ${d.ends[1]}` }, h('i', { class: 'arrow down' }), d.ends[1]),
          h('span', { title: `Towards ${d.ends[0]}` }, h('i', { class: 'arrow up' }), d.ends[0]),
        ),
    strip,
    line.liveRoute
      ? ''
      : h('p', { class: 'fineprint' }, 'Train positions and times come from the timetable; Prasarana publishes no live train positions yet.'),
  );

  let chipKey = '';
  const update = () => {
    const x = host.line(id);
    if (!x) return;
    const c = [
      x.liveBuses !== undefined ? `${x.liveBuses} live buses` : `${x.trains} trains now`,
      x.headway ? `every ${fmtMin(x.headway)} min` : 'not running now',
      x.hours ?? '',
    ].filter(Boolean);
    if (c.join('|') !== chipKey) {
      chipKey = c.join('|');
      chips.replaceChildren(...c.map((t, i) => h('span', { class: `chip${i === 0 && (x.trains || x.liveBuses) ? ' live' : ''}` }, i === 0 ? h('i') : '', t)));
    }
    if (ride) ride.disabled = x.trains === 0;
    x.stations.forEach((s, i) => {
      setText(etas[i].down, s.down);
      setText(etas[i].up, s.up);
      etas[i].down.classList.toggle('now', s.down === 'now');
      etas[i].up.classList.toggle('now', s.up === 'now');
    });
    const seen = new Set<string>();
    for (const m of x.markers) {
      seen.add(m.id);
      let elm = markerEls.get(m.id);
      if (!elm) {
        elm = h('button', {
          type: 'button',
          class: `strip-train ${m.down ? 'down' : 'up'}`,
          title: `Train to ${m.down ? d.ends[1] : d.ends[0]}`,
          'aria-label': `Train to ${m.down ? d.ends[1] : d.ends[0]}`,
          onclick: () => panel.show({ kind: 'train', id: m.id }, { fly: true }),
        });
        markerEls.set(m.id, elm);
        markersEl.append(elm);
        // Place new markers without sliding them in from the top.
        elm.style.top = `${m.pos * ROW + ROW / 2}px`;
        void elm.offsetTop;
      }
      elm.classList.toggle('dwelling', m.dwelling);
      elm.style.top = `${m.pos * ROW + ROW / 2}px`;
    }
    for (const [k, elm] of markerEls) {
      if (!seen.has(k)) {
        elm.remove();
        markerEls.delete(k);
      }
    }
  };
  update();
  return { el, title: line.name, update, accent: line.hex };
}

function stationView(host: PanelHost, panel: Panel, key: string): Mounted {
  const d = host.station(key);
  if (!d) return missing('This station');
  const view: View = { kind: 'station', key };
  const list = h('ul', { class: 'rows arrivals' });
  const note = h('p', { class: 'fineprint' });
  let listKey = '';
  const timeEls: HTMLElement[][] = [];
  const el = h(
    'div',
    { class: 'view station' },
    head(h('span', { class: 'head-ico' }, icon('pin', 22)), d.station.name, 'Station', undefined),
    h('div', { class: 'chips' }, ...d.station.lines.map((l) => h('button', { type: 'button', class: 'chip line-chip', onclick: () => panel.show({ kind: 'line', id: l.id }) }, badge(l.badge, l.hex, l.ink, 'mini'), l.name))),
    h('div', { class: 'actions' }, button('Show on map', 'locate', () => host.showOnMap(view))),
    section('Next trains', h('span', { class: 'legend' }, 'from the timetable')),
    list,
    note,
  );
  const update = () => {
    const x = host.station(key);
    if (!x) return;
    setText(note, x.note ?? '');
    const k = x.arrivals.map((a) => `${a.line.id}>${a.to}`).join(',');
    if (k !== listKey) {
      listKey = k;
      timeEls.length = 0;
      list.replaceChildren(
        ...x.arrivals.map((a) => {
          const times = [0, 1, 2].map((i) => h('span', { class: i === 0 ? 'first' : '' }));
          timeEls.push(times);
          return row({ cls: 'arrival', onclick: () => panel.show({ kind: 'line', id: a.line.id }) }, badge(a.line.badge, a.line.hex, a.line.ink), `to ${a.to}`, a.line.name, h('span', { class: 'times' }, ...times)).li;
        }),
      );
      if (!x.arrivals.length) list.append(h('li', { class: 'empty' }, h('b', {}, 'No trains listed'), 'This station has no timetabled trains.'));
    }
    x.arrivals.forEach((a, i) =>
      timeEls[i]?.forEach((t, j) => {
        setText(t, a.times[j] ?? (j === 0 ? 'none soon' : ''));
        t.classList.toggle('now', a.times[j] === 'now');
      }),
    );
  };
  update();
  return { el, title: d.station.name, update, accent: d.station.lines[0]?.hex };
}

function trainView(host: PanelHost, panel: Panel, id: string): Mounted {
  const d = host.train(id);
  if (!d) return missing('This train', 'It may have reached the end of its trip.');
  const timeline = new TimelineView();
  const stats = new StatsGrid();
  const follow = button('Follow', 'follow', () => host.follow(!host.following()));
  const gone = h('p', { class: 'note warn' }, 'This train has reached the end of its trip.');
  gone.hidden = true;
  const el = h(
    'div',
    { class: 'view vehicle' },
    head(badge(d.line.badge, d.line.hex, d.line.ink, 'xl glow'), d.line.name, `To ${d.to}`, { text: 'Timetable estimate', live: false }),
    timeline.el,
    stats.el,
    gone,
    h('div', { class: 'actions' }, follow, button('Whole line', 'route', () => panel.show({ kind: 'line', id: d.line.id }, { fly: true }))),
    h('p', { class: 'fineprint' }, "Placed from the timetable: Prasarana doesn't publish live train positions yet."),
  );
  const update = () => {
    const x = host.train(id);
    gone.hidden = !!x;
    follow.setAttribute('aria-pressed', String(host.following()));
    if (!x) return;
    timeline.update(x.timeline);
    stats.update(x.stats);
  };
  update();
  return { el, title: `Train to ${d.to}`, update, accent: d.line.hex };
}

function busView(host: PanelHost, panel: Panel, key: string): Mounted {
  const d = host.bus(key);
  if (!d) return missing('This bus', 'It stopped reporting its position.');
  const timeline = new TimelineView();
  const stats = new StatsGrid();
  const warn = h('p', { class: 'note warn' }, icon('alert', 16), 'Bunched: another bus on this route is less than 300 m away.');
  const follow = button('Follow', 'follow', () => host.follow(!host.following()));
  const el = h(
    'div',
    { class: 'view vehicle' },
    head(routeBadge(d.short, d.feed, 'xl'), d.title, d.subtitle, { text: 'Live GPS', live: true }),
    timeline.el,
    stats.el,
    warn,
    h(
      'div',
      { class: 'actions' },
      follow,
      d.routeKey ? button('Route', 'route', () => panel.show({ kind: 'route', key: d.routeKey! }, { fly: true })) : '',
    ),
    h('p', { class: 'fineprint' }, 'Shown 60 s behind live GPS, so it glides between updates.'),
  );
  const update = () => {
    const x = host.bus(key);
    follow.setAttribute('aria-pressed', String(host.following()));
    if (!x) return;
    timeline.update(x.timeline);
    stats.update(x.stats);
    warn.hidden = !x.bunched;
  };
  update();
  return { el, title: `Bus ${d.short}`, update, accent: FEED_ACCENT[d.feed] };
}

function routeView(host: PanelHost, panel: Panel, key: string): Mounted {
  const d = host.route(key);
  if (!d) return missing('This route');
  const view: View = { kind: 'route', key };
  const stats = new StatsGrid();
  const list = h('ul', { class: 'rows' });
  const note = h('p', { class: 'fineprint' });
  let listKey = '';
  const el = h(
    'div',
    { class: 'view route' },
    head(routeBadge(d.short, d.feed, 'xl'), d.title, d.subtitle),
    h('div', { class: 'actions' }, button('Show on map', 'locate', () => host.showOnMap(view))),
    stats.el,
    section('On the road now'),
    list,
    note,
  );
  const update = () => {
    const x = host.route(key);
    if (!x) return;
    stats.update(x.stats);
    setText(note, x.note ?? '');
    const k = x.buses.map((b) => `${b.key}:${b.next}:${b.speed}:${b.bunched}`).join(',');
    if (k === listKey) return;
    listKey = k;
    list.replaceChildren(
      ...x.buses.map(
        (b) =>
          row(
            { onclick: () => panel.show({ kind: 'bus', key: b.key }, { fly: true }), cls: b.bunched ? 'bunched' : '' },
            h('span', { class: 'row-ico' }, icon('bus', 16)),
            b.plate,
            b.next ? `next ${b.next}` : 'between stops',
            b.speed,
          ).li,
      ),
    );
    if (!x.buses.length) list.append(h('li', { class: 'empty' }, h('b', {}, 'No buses right now'), 'None of this route’s buses are reporting.'));
  };
  update();
  return { el, title: `Route ${d.short}`, update, accent: FEED_ACCENT[d.feed] };
}

function bunchingView(host: PanelHost, panel: Panel): Mounted {
  const list = h('ul', { class: 'rows' });
  let key = '';
  const el = h(
    'div',
    { class: 'view bunching' },
    h(
      'p',
      { class: 'lede' },
      'Buses on the same route and direction less than 300 m apart right now. Whoever waits behind them usually waits much longer.',
    ),
    list,
  );
  const update = () => {
    const bunches = host.bunches();
    const k = bunches.map((b) => `${b.id}:${b.gapM}`).join(',');
    if (k === key) return;
    key = k;
    list.replaceChildren();
    if (!bunches.length) {
      list.append(h('li', { class: 'empty' }, h('b', {}, 'No bunched buses right now'), 'Every bus is a healthy gap from the next.'));
      return;
    }
    for (const b of bunches) {
      const sched = b.scheduledMin ? `due every ${fmtMin(b.scheduledMin)} min` : 'no trips scheduled this hour';
      const gap = h('span', { class: 'gap' });
      b.buses.forEach((_, i) => {
        if (i) gap.append(h('em', { style: `width:${Math.max(6, Math.min(60, b.gapM / 5 / (b.buses.length - 1)))}px` }));
        gap.append(h('i'));
      });
      list.append(
        row(
          { onclick: () => panel.show({ kind: 'bus', key: b.buses[b.buses.length - 1].key }, { fly: true }) },
          routeBadge(b.route.short, b.route.feed),
          `${b.buses.length} buses ${b.gapM} m apart`,
          h('span', {}, b.near ? `near ${b.near} · ${sched}` : sched, gap),
        ).li,
      );
    }
  };
  update();
  return { el, title: 'Bunched buses', update, accent: '#ffb020' };
}

function reliabilityView(host: PanelHost, panel: Panel): Mounted {
  const el = h('div', { class: 'view reliability' });
  let sort: 'worst' | 'route' | 'wait' | 'bunched' = 'worst';
  let showLow = false;
  let rendered: ReliabilityJson | null | undefined = undefined;
  const render = () => {
    const data = host.reliability();
    rendered = data;
    el.replaceChildren();
    if (data === undefined) {
      el.append(h('p', { class: 'empty' }, 'Loading…'));
      return;
    }
    if (!data || !data.routes.length) {
      el.append(h('div', { class: 'empty' }, h('b', {}, 'No reliability data yet'), 'Recording the live feed for a few weeks builds this table.'));
      return;
    }
    const from = Date.parse(data.window.from);
    const to = Date.parse(data.window.to);
    el.append(
      h(
        'p',
        { class: 'lede' },
        'How long people really wait compared with the timetable, from ',
        h('b', {}, `${fmtMin(data.window.hours)} h`),
        ` of recordings (${formatKlDate(from)} ${formatKlTime(from, false)} – ${formatKlDate(to)} ${formatKlTime(to, false)}).`,
        data.window.hours < 24 ? ' A small sample, so treat it as a demo.' : '',
      ),
    );
    const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Sort' });
    for (const [k, label] of [
      ['worst', 'Worst first'],
      ['wait', 'Extra wait'],
      ['bunched', 'Bunched'],
      ['route', 'Route'],
    ] as const) {
      chips.append(
        h(
          'button',
          {
            type: 'button',
            class: 'chip toggle',
            'aria-pressed': String(sort === k),
            onclick: () => {
              sort = k;
              render();
            },
          },
          label,
        ),
      );
    }
    const ratio = (r: ReliabilityRoute) => (r.promisedMin ? r.actualMin / r.promisedMin : 0);
    const rows = data.routes
      .filter((r) => showLow || r.gaps >= data.minGaps)
      .slice()
      .sort((a, b) =>
        sort === 'route'
          ? a.short.localeCompare(b.short, undefined, { numeric: true })
          : sort === 'wait'
            ? b.ewtMin - a.ewtMin
            : sort === 'bunched'
              ? b.bunchedPct - a.bunchedPct
              : ratio(b) - ratio(a),
      );
    const scale = Math.max(1, ...rows.map((r) => Math.max(r.actualMin, r.promisedMin))) * 1.05;
    const list = h('ul', { class: 'rows' });
    for (const r of rows) {
      const q = ratio(r);
      const cls = q >= 1.5 ? 'bad' : q <= 1.15 ? 'ok' : '';
      list.append(
        row(
          { onclick: () => panel.show({ kind: 'route', key: r.key }, { fly: true }), cls: r.gaps < data.minGaps ? 'low' : '' },
          routeBadge(r.short, r.feed),
          `${fmtMin(r.actualMin)} min apart, due every ${fmtMin(r.promisedMin)}`,
          h(
            'span',
            { class: 'bars' },
            h('i', { class: `actual ${cls}`, style: `width:${(100 * r.actualMin) / scale}%` }),
            h('i', { class: 'promised', style: `left:${(100 * r.promisedMin) / scale}%` }),
          ),
          h('span', { class: 'ratio' }, h('b', { class: cls }, signedMin(r.ewtMin)), h('small', {}, 'min wait')),
        ).li,
      );
    }
    const toggle = h('input', { type: 'checkbox', checked: showLow }) as HTMLInputElement;
    toggle.addEventListener('change', () => {
      showLow = toggle.checked;
      render();
    });
    el.append(
      chips,
      h('p', { class: 'key' }, h('span', {}, h('i', { class: 'k-actual' }), 'recorded gap'), h('span', {}, h('i', { class: 'k-promised' }), 'timetable gap')),
      list,
      rows.length ? '' : h('p', { class: 'empty' }, 'No route has enough data yet.'),
      h('label', { class: 'check' }, toggle, `Include routes with fewer than ${data.minGaps} measured gaps`),
      h('p', { class: 'fineprint' }, data.method),
    );
  };
  render();
  return { el, title: 'Reliability', update: () => host.reliability() !== rendered && render(), accent: '#3ddc97' };
}

function aboutView(): Mounted {
  const el = h('div', { class: 'view about' });
  el.innerHTML = `
    <p><b>Buses</b> are at their real GPS positions from Prasarana's GTFS-Realtime feed on
      <a href="https://developer.data.gov.my/realtime-api/gtfs-realtime" target="_blank" rel="noopener">data.gov.my</a>,
      which updates every 30&nbsp;s. They're drawn a minute behind live so they can glide along their route.</p>
    <p><b>Trains</b> are estimates. Prasarana publishes no live train positions, only how often trains run and how
      long they take between stations, so each train is where the timetable says it should be. The Sunway BRT runs
      buses, so it shows live buses.</p>
    <p><b>Light trails</b> show where each vehicle was over the last minute or so. <b>Reliability</b> compares the
      gap between buses the timetable promises with the gap the live feed recorded.</p>
    <p><b>3D city</b> from OpenStreetMap via OpenFreeMap. In Auto, colours and light follow the real sun over KL.</p>
    <h3 class="section"><span>Shortcuts</span></h3>
    <dl class="keys">
      <dt><kbd>/</kbd></dt><dd>Search</dd>
      <dt><kbd>T</kbd></dt><dd>Start or stop the tour</dd>
      <dt><kbd>L</kbd></dt><dd>Switch lighting</dd>
      <dt><kbd>F</kbd></dt><dd>Follow the selected vehicle</dd>
      <dt><kbd>Esc</kbd></dt><dd>Back</dd>
    </dl>
    <p class="fineprint">Inspired by Mini Tokyo 3D. Code on
      <a href="https://github.com/saadsgit/KL" target="_blank" rel="noopener">GitHub</a>.</p>`;
  return { el, title: 'About' };
}

function missing(what: string, why = 'It isn’t available right now.'): Mounted {
  return { el: h('div', { class: 'view' }, h('div', { class: 'empty' }, h('b', {}, `${what} isn’t on the map`), why)), title: '' };
}

function searchResults(host: PanelHost, panel: Panel, query: string, active: number): { mounted: Mounted; hits: SearchHit[] } {
  const hits = host.search(query);
  const list = h('ul', { class: 'rows results', role: 'listbox' });
  hits.forEach((hit, i) => {
    let r;
    if (hit.kind === 'line') {
      r = row({ onclick: () => panel.open(hit), cls: i === active ? 'active' : '' }, badge(hit.line.badge, hit.line.hex, hit.line.ink), hit.line.name, `${hit.line.category} line`);
    } else if (hit.kind === 'station') {
      const lines = h('span', { class: 'mini-badges' }, ...hit.station.lines.map((l) => badge(l.badge, l.hex, l.ink, 'mini')));
      r = row({ onclick: () => panel.open(hit), cls: i === active ? 'active' : '' }, h('span', { class: 'row-ico' }, icon('pin', 16)), hit.station.name, lines);
    } else {
      r = row(
        { onclick: () => panel.open(hit), cls: i === active ? 'active' : '' },
        routeBadge(hit.route.short, hit.route.feed),
        hit.route.long,
        hit.route.feed === 'kl' ? 'Rapid KL bus route' : 'MRT feeder bus route',
      );
    }
    list.append(r.li);
  });
  const el = h(
    'div',
    { class: 'view search' },
    hits.length ? list : h('div', { class: 'empty' }, h('b', {}, 'Nothing found'), 'Try a station, a line such as KJ, or a bus route such as 300.'),
  );
  return { mounted: { el, title: '' }, hits };
}

// ---------- the panel ----------

/** Views that leave half the map visible on phones, so you can see what they're about. */
export const HALF_SHEET_VIEWS = new Set<string>(['train', 'bus', 'station']);

export class Panel {
  private stack: View[] = [{ kind: 'home' }];
  /** Title of each view in the stack, for the back button. */
  private titles: string[] = [''];
  private mounted: Mounted | null = null;
  private query = '';
  private hits: SearchHit[] = [];
  private active = 0;
  private el = byId('panel');
  private body = byId('panel-body');
  private crumb = byId('crumb');
  private crumbTitle = byId('crumb-title');
  private input = byId<HTMLInputElement>('search');
  private dockCounts = byId('dock-counts');
  private showingResults = false;
  private swiped = 0;

  constructor(private host: PanelHost) {
    const colors = host.lineRows().map((r) => r.line.hex);
    this.el.style.setProperty('--lines', `linear-gradient(90deg, ${colors.join(', ')})`);
    byId('crumb-back').addEventListener('click', () => this.back());
    byId('panel-collapse').addEventListener('click', () => this.setOpen(false));
    byId('dock').addEventListener('click', () => this.setOpen(true));
    byId('panel-grip').addEventListener('click', () => {
      // A swipe on the grip also ends in a click; the swipe already moved the sheet.
      if (performance.now() - this.swiped < 400) return;
      this.setSheet(document.body.classList.contains('sheet-peek'));
    });
    this.input.addEventListener('input', () => {
      this.query = this.input.value.trim();
      this.active = 0;
      this.render('replace', false);
    });
    this.input.addEventListener('focus', () => this.setSheet(true));
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!this.hits.length) return;
        e.preventDefault();
        this.active = (this.active + (e.key === 'ArrowDown' ? 1 : -1) + this.hits.length) % this.hits.length;
        this.render('replace', false);
      } else if (e.key === 'Enter' && this.hits[this.active]) {
        e.preventDefault();
        this.open(this.hits[this.active]);
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        if (this.query) this.clearSearch();
        else this.input.blur();
      }
    });
    byId('search-clear').addEventListener('click', () => {
      this.clearSearch();
      this.input.focus();
    });
    this.swipe();
    if (phone()) document.body.classList.add('sheet-peek');
    this.measure();
    window.addEventListener('resize', () => this.measure());
    void document.fonts?.ready.then(() => this.measure());
    this.render('push', false);
  }

  get view(): View {
    return this.stack[this.stack.length - 1];
  }

  get depth(): number {
    return this.stack.length;
  }

  get isOpen(): boolean {
    return !document.body.classList.contains('panel-closed');
  }

  /** On phones, how much of the bottom of the screen the folded sheet covers. */
  get peekHeight(): number {
    return parseFloat(document.body.style.getPropertyValue('--peek')) || 132;
  }

  /**
   * Show a view. `replace` swaps the top of the stack instead of adding to it; `fly` asks the
   * map to move to it; `expand: false` leaves a closed panel or folded sheet as it is.
   */
  show(view: View, opts: { replace?: boolean; fly?: boolean; expand?: boolean } = {}): void {
    if (this.query) this.clearSearch(false);
    // Lay the panel out first, so the map flies into the area the panel leaves free.
    if (opts.expand !== false) {
      this.setOpen(true);
      this.setSheet(true);
    }
    const same = sameView(view, this.view);
    if (!same) {
      if (opts.replace) this.stack[this.stack.length - 1] = view;
      else this.stack.push(view);
      if (this.stack.length > 12) {
        this.stack.splice(1, this.stack.length - 12);
        this.titles.splice(1, this.titles.length - 12);
      }
    }
    // Picking the view that was open under the search results only needs the results cleared.
    if (!same || this.showingResults) this.render(opts.replace || same ? 'replace' : 'push', opts.fly ?? false);
    else if (opts.fly) this.host.viewChanged(view, 'replace', true);
  }

  /** Open a search hit. */
  open(hit: SearchHit): void {
    this.input.blur();
    if (hit.kind === 'line') this.show({ kind: 'line', id: hit.line.id }, { fly: true });
    else if (hit.kind === 'station') this.show({ kind: 'station', key: hit.station.key }, { fly: true });
    else this.show({ kind: 'route', key: hit.route.key }, { fly: true });
  }

  back(): void {
    if (this.query) return this.clearSearch();
    if (this.stack.length <= 1) return;
    this.stack.pop();
    this.render('back', false);
  }

  /** Leave a vehicle or station view, for example when the map is clicked elsewhere. */
  dismissSelection(): void {
    const v = this.view;
    if (isVehicle(v) || v.kind === 'station') this.back();
  }

  focusSearch(): void {
    this.setOpen(true);
    this.setSheet(true);
    this.input.focus();
    this.input.select();
  }

  clearSearch(rerender = true): void {
    this.query = '';
    this.input.value = '';
    this.hits = [];
    if (rerender) this.render('replace', false);
  }

  update(): void {
    this.mounted?.update?.();
  }

  setOpen(open: boolean): void {
    if (open === this.isOpen) return;
    document.body.classList.toggle('panel-closed', !open);
    byId('dock').hidden = open;
    this.el.toggleAttribute('inert', !open);
  }

  /** Phones: expand the bottom sheet, or fold it down to its header. */
  setSheet(expanded: boolean): void {
    if (!phone() || expanded === !document.body.classList.contains('sheet-peek')) return;
    document.body.classList.toggle('sheet-peek', !expanded);
    if (!expanded) this.input.blur();
  }

  setClock(nowMs: number): void {
    const t = formatKlTime(nowMs);
    setText(byId('clock-hm'), t.slice(0, 5));
    setText(byId('clock-s'), t.slice(6));
    setText(byId('dock-time'), t.slice(0, 5));
  }

  setStatus(text: string, state: 'on' | 'warn' | 'off'): void {
    setText(byId('status-text'), text);
    const dot = byId('live');
    dot.classList.toggle('on', state === 'on');
    dot.classList.toggle('warn', state === 'warn');
  }

  /** A ripple on the live dot when fresh bus positions arrive. */
  pulseLive(): void {
    const dot = byId('live');
    dot.classList.remove('ping');
    void dot.offsetWidth;
    dot.classList.add('ping');
  }

  setDockCounts(c: Counts): void {
    setText(this.dockCounts, `${c.trains} trains · ${c.kl + c.feeder} buses`);
  }

  private render(how: How, fly: boolean): void {
    let mounted: Mounted;
    if (this.query) {
      const r = searchResults(this.host, this, this.query, this.active);
      mounted = r.mounted;
      this.hits = r.hits;
    } else mounted = this.mount(this.view);
    // Typing in the search box swaps results in place; everything else slides.
    const swap = how === 'replace' && !!this.query && this.showingResults;
    this.showingResults = !!this.query;
    this.mounted = mounted;
    if (!swap) mounted.el.classList.add(how === 'back' ? 'enter-back' : how === 'push' ? 'enter' : 'enter-swap');
    this.body.replaceChildren(mounted.el);
    if (!swap) this.body.scrollTop = 0;
    document.body.classList.toggle('searching', !!this.query);
    document.body.dataset.view = this.query ? 'search' : this.view.kind;
    if (!this.query) {
      this.titles.length = this.stack.length;
      this.titles[this.stack.length - 1] = mounted.title;
    }
    const showCrumb = !this.query && this.stack.length > 1;
    this.crumb.hidden = !showCrumb;
    // The back button names where it goes.
    if (showCrumb) setText(this.crumbTitle, this.titles[this.stack.length - 2] || 'Home');
    this.el.classList.toggle('accented', !!mounted.accent);
    this.el.style.setProperty('--accent', mounted.accent ?? NEUTRAL_ACCENT);
    if (!this.query) this.host.viewChanged(this.view, how, fly);
  }

  private mount(view: View): Mounted {
    switch (view.kind) {
      case 'home':
        return homeView(this.host, this);
      case 'line':
        return lineView(this.host, this, view.id);
      case 'station':
        return stationView(this.host, this, view.key);
      case 'train':
        return trainView(this.host, this, view.id);
      case 'bus':
        return busView(this.host, this, view.key);
      case 'route':
        return routeView(this.host, this, view.key);
      case 'bunching':
        return bunchingView(this.host, this);
      case 'reliability':
        return reliabilityView(this.host, this);
      case 'about':
        return aboutView();
    }
  }

  /** Phones: the folded sheet shows its header and the search box. */
  private measure(): void {
    // Phones have no closed state, only a folded sheet.
    if (phone() && !this.isOpen) this.setOpen(true);
    const search = this.el.querySelector<HTMLElement>('.searchbox');
    if (!search) return;
    const peek = Math.round(search.offsetTop + search.offsetHeight + 12);
    document.body.style.setProperty('--peek', `${peek}px`);
  }

  /** Phones: swipe the sheet's header up to expand it and down to fold it. */
  private swipe(): void {
    let startY = 0;
    let tracking = false;
    this.el.addEventListener('pointerdown', (e) => {
      const t = e.target as HTMLElement;
      if (!phone() || t.closest('input, a, .panel-body') || (t.closest('button') && !t.closest('#panel-grip'))) return;
      startY = e.clientY;
      tracking = true;
    });
    this.el.addEventListener('pointerup', (e) => {
      if (!tracking) return;
      tracking = false;
      const dy = e.clientY - startY;
      if (Math.abs(dy) < 30) return;
      this.swiped = performance.now();
      this.setSheet(dy < 0);
    });
    this.el.addEventListener('pointercancel', () => (tracking = false));
  }
}
