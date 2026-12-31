// Small DOM helpers. Text that comes from the live feed is always inserted as text nodes.

import type { FeedKey } from './types';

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

export const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** Set text only when it changed, so updates many times a second don't touch the DOM. */
export function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

export function badge(text: string, color: string, ink: string, extra = ''): HTMLElement {
  const el = h('span', { class: `badge ${extra}`.trim() }, text);
  el.style.setProperty('--c', color);
  el.style.setProperty('--ink', ink);
  return el;
}

export function routeBadge(text: string, feed: FeedKey, extra = ''): HTMLElement {
  return h('span', { class: `badge ${feed} ${extra}`.trim() }, text);
}

export const fmtMin = (m: number) => (m < 10 ? m.toFixed(1).replace(/\.0$/, '') : String(Math.round(m)));

/** "+2.2", "−0.4" or "0". */
export function signedMin(v: number): string {
  const text = fmtMin(Math.abs(v));
  if (text === '0') return '0';
  return (v > 0 ? '+' : '−') + text;
}

/** Numbers that roll to their new value instead of jumping. */
export class Counter {
  private shown = NaN;
  private target = NaN;

  constructor(private el: HTMLElement) {}

  set(value: number): void {
    if (value === this.target) return;
    if (Number.isNaN(this.shown) || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.shown = this.target = value;
      this.el.textContent = String(value);
      return;
    }
    const from = this.shown;
    const start = performance.now();
    this.target = value;
    const step = (now: number) => {
      if (this.target !== value) return;
      const f = Math.min(1, (now - start) / 700);
      this.shown = Math.round(from + (value - from) * (1 - (1 - f) ** 3));
      this.el.textContent = String(this.shown);
      if (f < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}
