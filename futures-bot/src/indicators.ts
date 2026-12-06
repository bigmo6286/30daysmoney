import type { Bar } from "./types.js";

// Every function returns an array the same length as its input. Entry i uses
// only inputs 0..i, and is NaN until enough history exists.

const nans = (n: number): number[] => new Array<number>(n).fill(NaN);

export function sma(x: number[], n: number): number[] {
  const out = nans(x.length);
  let sum = 0;
  for (let i = 0; i < x.length; i++) {
    sum += x[i]!;
    if (i >= n) sum -= x[i - n]!;
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

/** Exponential average, seeded with the simple average of the first n values. */
export function ema(x: number[], n: number): number[] {
  const out = nans(x.length);
  if (x.length < n) return out;
  const k = 2 / (n + 1);
  let prev = 0;
  for (let i = 0; i < n; i++) prev += x[i]! / n;
  out[n - 1] = prev;
  for (let i = n; i < x.length; i++) {
    prev = x[i]! * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** Rolling (population) standard deviation. */
export function stdev(x: number[], n: number): number[] {
  const out = nans(x.length);
  let sum = 0;
  let sq = 0;
  for (let i = 0; i < x.length; i++) {
    sum += x[i]!;
    sq += x[i]! * x[i]!;
    if (i >= n) {
      sum -= x[i - n]!;
      sq -= x[i - n]! * x[i - n]!;
    }
    if (i >= n - 1) out[i] = Math.sqrt(Math.max(0, sq / n - (sum / n) ** 2));
  }
  return out;
}

function rolling(x: number[], n: number, pick: (a: number, b: number) => number): number[] {
  const out = nans(x.length);
  for (let i = n - 1; i < x.length; i++) {
    let m = x[i]!;
    for (let j = i - n + 1; j < i; j++) m = pick(m, x[j]!);
    out[i] = m;
  }
  return out;
}

/** Highest value of the last n entries, including the current one. */
export const highest = (x: number[], n: number): number[] => rolling(x, n, Math.max);
export const lowest = (x: number[], n: number): number[] => rolling(x, n, Math.min);

/** Wilder smoothing: seeded with the simple average of the first n values. */
function wilder(x: number[], n: number, first: number): number[] {
  const out = nans(x.length);
  if (x.length < first + n) return out;
  let prev = 0;
  for (let i = first; i < first + n; i++) prev += x[i]! / n;
  out[first + n - 1] = prev;
  for (let i = first + n; i < x.length; i++) {
    prev = (prev * (n - 1) + x[i]!) / n;
    out[i] = prev;
  }
  return out;
}

/** Average true range (Wilder). */
export function atr(bars: Bar[], n: number): number[] {
  const tr = bars.map((b, i) => {
    const pc = i > 0 ? bars[i - 1]!.c : b.c;
    return Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
  });
  return wilder(tr, n, 0);
}

/** Relative strength index (Wilder), 0..100. */
export function rsi(x: number[], n: number): number[] {
  const up = x.map((v, i) => (i > 0 ? Math.max(0, v - x[i - 1]!) : 0));
  const dn = x.map((v, i) => (i > 0 ? Math.max(0, x[i - 1]! - v) : 0));
  const au = wilder(up, n, 1);
  const ad = wilder(dn, n, 1);
  return au.map((u, i) => (Number.isNaN(u) ? NaN : ad[i] === 0 ? 100 : 100 - 100 / (1 + u / ad[i]!)));
}
