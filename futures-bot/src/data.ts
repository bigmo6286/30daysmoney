import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fundingHistory, intervalMs, klines } from "./bybit.js";
import type { Bar, Funding } from "./types.js";

export const DATA_DIR = process.env.FUTURES_DATA_DIR ? resolve(process.env.FUTURES_DATA_DIR) : join(dirname(fileURLToPath(import.meta.url)), "..", "data");

export interface History {
  symbol: string;
  interval: string;
  fetchedAt: number;
  bars: Bar[];
  funding: Funding[];
}

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

/** History for a backtest, cached on disk for an hour so reruns are instant. */
export async function history(symbol: string, interval: string, days: number, refresh = false): Promise<History> {
  const file = join(DATA_DIR, `${symbol}-${interval}-${days}d.json`);
  const cached = await readJson<History>(file);
  if (cached && !refresh && Date.now() - cached.fetchedAt < 3_600_000) return cached;
  const h = await live(symbol, interval, Date.now() - days * 86_400_000);
  await writeJson(file, h);
  return h;
}

/** Fresh candles and funding from startMs to now, never cached. */
export async function live(symbol: string, interval: string, startMs: number): Promise<History> {
  const step = intervalMs(interval);
  const start = Math.floor(startMs / step) * step;
  const now = Date.now();
  const [bars, funding] = await Promise.all([klines(symbol, interval, start, now), fundingHistory(symbol, start, now)]);
  if (!bars.length) throw new Error(`no candles returned for ${symbol}`);
  return { symbol, interval, fetchedAt: now, bars, funding };
}
