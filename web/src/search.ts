// Search across rail lines, stations and bus routes. A few hundred items, so a scan with simple
// scoring is instant: exact codes ("KJ", "300", "KJ15") first, then name prefixes, then words.

import type { BusRoute } from './buses';
import type { RailLine, Station } from './rail';

export type SearchHit =
  | { kind: 'line'; line: RailLine }
  | { kind: 'station'; station: Station }
  | { kind: 'route'; route: BusRoute };

interface Entry {
  hit: SearchHit;
  name: string;
  words: string[];
  codes: string[];
  weight: number;
}

const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

export class SearchIndex {
  private entries: Entry[] = [];

  constructor(lines: RailLine[], stations: Station[], routes: Iterable<BusRoute>) {
    const add = (hit: SearchHit, name: string, codes: string[], weight: number) => {
      const n = normalize(name);
      this.entries.push({ hit, name: n, words: n.split(' '), codes: codes.map(normalize).filter(Boolean), weight });
    };
    for (const line of lines) add({ kind: 'line', line }, line.name, [line.badge, line.code, line.id, line.category], 3);
    for (const station of stations) add({ kind: 'station', station }, station.name, station.ids, 2);
    for (const route of routes) add({ kind: 'route', route }, `${route.short} ${route.long}`, [route.short], 1);
  }

  query(text: string, limit = 12): SearchHit[] {
    const tokens = normalize(text).split(' ').filter(Boolean);
    if (!tokens.length) return [];
    const scored: { e: Entry; score: number }[] = [];
    for (const e of this.entries) {
      let total = 0;
      for (const tok of tokens) {
        let best = 0;
        if (e.codes.includes(tok)) best = 120;
        else if (e.codes.some((c) => c.startsWith(tok))) best = 90;
        else if (e.name.startsWith(tok)) best = 80;
        else if (e.words.some((w) => w.startsWith(tok))) best = 60;
        else if (tok.length > 2 && e.name.includes(tok)) best = 30;
        if (!best) {
          total = 0;
          break;
        }
        total += best;
      }
      if (total) scored.push({ e, score: total + e.weight - e.name.length * 0.01 });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.e.hit);
  }
}
