import { createHmac } from "node:crypto";
import type { Side } from "./types.js";

// Signed Bybit v5 client for placing orders. It can only reach Bybit's two fake-money
// environments; there is no setting that points it at the real exchange.

export const TRADE_ENVS = {
  /** Separate exchange with its own prices and free test funds. */
  testnet: { trade: "https://api-testnet.bybit.com", market: "https://api-testnet.bybit.com" },
  /** Demo trading: real market prices, pretend funds. */
  demo: { trade: "https://api-demo.bybit.com", market: "https://api.bybit.com" },
} as const;
export type TradeEnv = keyof typeof TRADE_ENVS;

export interface Position {
  side: Side;
  qty: number;
  entryPx: number;
  stop?: number;
}

export interface Instrument {
  qtyStep: string;
  minQty: number;
  tick: string;
}

export interface OrderReq {
  symbol: string;
  side: 1 | -1;
  /** Already rounded to the instrument's step. */
  qty: string;
  reduceOnly: boolean;
  /** Stop-loss price attached to the position, already rounded to the tick. */
  stop?: string;
  /** Unique per intended order, so a retry can never place it twice. */
  linkId: string;
}

export interface Exchange {
  env: TradeEnv;
  /** Host to read candles from, so signals and fills see the same prices. */
  marketBase: string;
  /** Account equity in USD. */
  equity(): Promise<number>;
  position(symbol: string): Promise<Position>;
  instrument(symbol: string): Promise<Instrument>;
  setLeverage(symbol: string, lev: number): Promise<void>;
  order(o: OrderReq): Promise<"placed" | "duplicate">;
}

export type Http = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Bybit v5 signature: HMAC-SHA256 over timestamp + key + recvWindow + (query string or JSON body). */
export function sign(secret: string, ts: number, key: string, recvWindow: number, payload: string): string {
  return createHmac("sha256", secret).update(`${ts}${key}${recvWindow}${payload}`).digest("hex");
}

const decimals = (step: string): number => (step.includes(".") ? step.split(".")[1]!.replace(/0+$/, "").length : 0);

/** Round down to a multiple of step (order sizes must never round up). */
export function floorTo(x: number, step: string): string {
  const n = Math.floor(x / Number(step) + 1e-9);
  return (n * Number(step)).toFixed(decimals(step));
}

/** Round to the nearest multiple of step (prices). */
export function roundTo(x: number, step: string): string {
  return (Math.round(x / Number(step)) * Number(step)).toFixed(decimals(step));
}

const RECV = 5000;
const LEVERAGE_UNCHANGED = 110043;
const DUPLICATE_LINK_ID = 110072;

export function bybitExchange(env: NodeJS.ProcessEnv = process.env, http: Http = fetch, now: () => number = Date.now): Exchange {
  const name = (env.BYBIT_TRADE_ENV || "testnet").trim() as TradeEnv;
  const hosts = TRADE_ENVS[name];
  if (!hosts) throw new Error(`BYBIT_TRADE_ENV must be "testnet" or "demo" (got "${name}")`);
  const key = (env.BYBIT_TEST_KEY || "").trim();
  const secret = (env.BYBIT_TEST_SECRET || "").trim();
  if (!key || !secret) throw new Error(`BYBIT_TEST_KEY and BYBIT_TEST_SECRET are not set: create an API key on Bybit ${name} and put both in .env`);

  // Errors name the endpoint and Bybit's message only: never the key, secret or signature.
  async function call<T>(method: "GET" | "POST", path: string, params: Record<string, unknown>, allow: number[] = []): Promise<{ code: number; result: T }> {
    const ts = now();
    const query = method === "GET" ? Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&") : "";
    const body = method === "POST" ? JSON.stringify(params) : "";
    const res = await http(`${hosts.trade}${path}${query ? `?${query}` : ""}`, {
      method,
      headers: {
        "content-type": "application/json",
        "X-BAPI-API-KEY": key,
        "X-BAPI-TIMESTAMP": String(ts),
        "X-BAPI-RECV-WINDOW": String(RECV),
        "X-BAPI-SIGN": sign(secret, ts, key, RECV, method === "GET" ? query : body),
      },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Bybit ${name} ${path}: HTTP ${res.status}`);
    const out = (await res.json()) as { retCode: number; retMsg: string; result: T };
    if (out.retCode !== 0 && !allow.includes(out.retCode)) throw new Error(`Bybit ${name} ${path}: ${out.retMsg} (${out.retCode})`);
    return { code: out.retCode, result: out.result };
  }

  return {
    env: name,
    marketBase: hosts.market,
    async equity() {
      const r = await call<{ list: { totalEquity: string }[] }>("GET", "/v5/account/wallet-balance", { accountType: "UNIFIED" });
      const v = Number(r.result.list[0]?.totalEquity);
      if (!Number.isFinite(v)) throw new Error(`Bybit ${name}: could not read account equity`);
      return v;
    },
    async position(symbol) {
      const r = await call<{ list: { side: string; size: string; avgPrice: string; stopLoss: string; positionIdx: number }[] }>(
        "GET", "/v5/position/list", { category: "linear", symbol });
      if (r.result.list.some((p) => p.positionIdx !== 0)) throw new Error(`${symbol} is in hedge mode on Bybit ${name}; switch it to one-way mode`);
      const p = r.result.list.find((x) => Number(x.size) > 0);
      if (!p) return { side: 0, qty: 0, entryPx: 0 };
      const stop = Number(p.stopLoss);
      return { side: p.side === "Buy" ? 1 : -1, qty: Number(p.size), entryPx: Number(p.avgPrice), stop: stop > 0 ? stop : undefined };
    },
    async instrument(symbol) {
      // Public, unsigned; read from the trading host so the limits match where orders go.
      const res = await http(`${hosts.trade}/v5/market/instruments-info?category=linear&symbol=${encodeURIComponent(symbol)}`);
      if (!res.ok) throw new Error(`Bybit ${name} instruments-info: HTTP ${res.status}`);
      const out = (await res.json()) as { result: { list: { lotSizeFilter: { qtyStep: string; minOrderQty: string }; priceFilter: { tickSize: string } }[] } };
      const i = out.result?.list?.[0];
      if (!i) throw new Error(`Bybit ${name}: unknown symbol ${symbol}`);
      return { qtyStep: i.lotSizeFilter.qtyStep, minQty: Number(i.lotSizeFilter.minOrderQty), tick: i.priceFilter.tickSize };
    },
    async setLeverage(symbol, lev) {
      await call("POST", "/v5/position/set-leverage", { category: "linear", symbol, buyLeverage: String(lev), sellLeverage: String(lev) }, [LEVERAGE_UNCHANGED]);
    },
    async order(o) {
      const r = await call("POST", "/v5/order/create", {
        category: "linear", symbol: o.symbol, side: o.side === 1 ? "Buy" : "Sell", orderType: "Market", qty: o.qty,
        reduceOnly: o.reduceOnly, positionIdx: 0, orderLinkId: o.linkId,
        ...(o.stop ? { stopLoss: o.stop, slTriggerBy: "MarkPrice" } : {}),
      }, [DUPLICATE_LINK_ID]);
      return r.code === DUPLICATE_LINK_ID ? "duplicate" : "placed";
    },
  };
}
