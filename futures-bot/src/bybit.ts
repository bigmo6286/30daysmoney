import type { Bar, Funding } from "./types.js";

// Public market data only: no API key, nothing in this file can place an order.

const BASE = process.env.BYBIT_BASE || "https://api.bybit.com";

export type Fetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Bybit interval code ("60", "240", "D") to milliseconds. */
export function intervalMs(interval: string): number {
  if (interval === "D") return 86_400_000;
  const m = Number(interval);
  if (!Number.isInteger(m) || m <= 0) throw new Error(`unsupported interval "${interval}" (use minutes like 60 or 240, or D)`);
  return m * 60_000;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function get<T>(path: string, params: Record<string, string | number>, f: Fetch, base = BASE): Promise<T> {
  const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(500 * 2 ** attempt);
    try {
      const res = await f(`${base}${path}?${qs}`);
      if (!res.ok) throw new Error(`Bybit ${path}: HTTP ${res.status}`);
      const body = (await res.json()) as { retCode: number; retMsg: string; result: T };
      if (body.retCode !== 0) throw new Error(`Bybit ${path}: ${body.retMsg} (${body.retCode})`);
      return body.result;
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

/** Closed candles for a USDT perpetual between startMs and endMs, oldest first. */
export async function klines(symbol: string, interval: string, startMs: number, endMs: number, f: Fetch = fetch, base?: string): Promise<Bar[]> {
  const step = intervalMs(interval);
  const byTime = new Map<number, Bar>();
  let end = endMs;
  while (end >= startMs) {
    // Bybit returns the newest `limit` candles in the window, newest first.
    const r = await get<{ list: string[][] }>("/v5/market/kline", { category: "linear", symbol, interval, start: startMs, end, limit: 1000 }, f, base);
    if (!r.list.length) break;
    for (const [t, o, h, l, c, v] of r.list) {
      byTime.set(Number(t), { t: Number(t), o: Number(o), h: Number(h), l: Number(l), c: Number(c), v: Number(v) });
    }
    if (r.list.length < 1000) break;
    end = Number(r.list[r.list.length - 1]![0]) - 1;
  }
  // Drop the candle that is still forming.
  return [...byTime.values()].filter((b) => b.t >= startMs && b.t + step <= endMs).sort((a, b) => a.t - b.t);
}

/** Funding settlements between startMs and endMs, oldest first. */
export async function fundingHistory(symbol: string, startMs: number, endMs: number, f: Fetch = fetch): Promise<Funding[]> {
  const byTime = new Map<number, Funding>();
  let end = endMs;
  while (end >= startMs) {
    const r = await get<{ list: { fundingRate: string; fundingRateTimestamp: string }[] }>(
      "/v5/market/funding/history", { category: "linear", symbol, startTime: startMs, endTime: end, limit: 200 }, f);
    if (!r.list.length) break;
    for (const x of r.list) byTime.set(Number(x.fundingRateTimestamp), { t: Number(x.fundingRateTimestamp), rate: Number(x.fundingRate) });
    if (r.list.length < 200) break;
    end = Math.min(...r.list.map((x) => Number(x.fundingRateTimestamp))) - 1;
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}
