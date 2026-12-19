import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bybitExchange, floorTo, roundTo, sign, type Exchange, type Http, type OrderReq, type Position } from "../src/exchange.js";
import { orderTest, tradeTick, type TradeConfig, type TradeState } from "../src/trade.js";
import type { Bar } from "../src/types.js";

const D = 4 * 3_600_000;
const cfg: TradeConfig = { strategy: "donchian", symbols: ["BTCUSDT"], interval: "240", risk: 0.01, maxLev: 3 };

/** Flat near 100 for 200 bars, a breakout to 110 for 4 bars, then a collapse to 60. */
const mk = (n: number): Bar[] => Array.from({ length: n }, (_, i) => {
  const p = i < 200 ? 100 + (i % 2) : i < 204 ? 110 : 60;
  return { t: i * D, o: p, h: p + 1, l: p - 1, c: p, v: 1 };
});

function fake(pos: Position = { side: 0, qty: 0, entryPx: 0 }, equity = 3000) {
  const orders: OrderReq[] = [];
  const leverage: number[] = [];
  const ex: Exchange = {
    env: "testnet",
    marketBase: "https://api-testnet.bybit.com",
    equity: async () => equity,
    position: async () => box.pos,
    instrument: async () => ({ qtyStep: "0.001", minQty: 0.001, tick: "0.10" }),
    setLeverage: async (_s, lev) => void leverage.push(lev),
    order: async (o) => {
      orders.push(o);
      box.pos = o.reduceOnly ? { side: 0, qty: 0, entryPx: 0 } : { side: o.side, qty: Number(o.qty), entryPx: 110, stop: Number(o.stop) };
      return "placed";
    },
  };
  const box = { pos, orders, leverage, ex };
  return box;
}

const deps = (ex: Exchange, n: number, send = true) => ({ ex, send, now: n * D, candles: async () => mk(n) });

describe("order maths", () => {
  it("rounds sizes down and prices to the tick", () => {
    expect(floorTo(0.0199, "0.001")).toBe("0.019");
    expect(floorTo(0.3, "0.1")).toBe("0.3"); // 0.3 / 0.1 is 2.9999999999999996 in floating point
    expect(floorTo(12.7, "1")).toBe("12");
    expect(roundTo(58685.53, "0.10")).toBe("58685.5");
    expect(roundTo(73.0449, "0.010")).toBe("73.04");
  });

  it("signs the way Bybit documents", () => {
    const expected = createHmac("sha256", "sec").update("1700000000000key5000category=linear&symbol=BTCUSDT").digest("hex");
    expect(sign("sec", 1_700_000_000_000, "key", 5000, "category=linear&symbol=BTCUSDT")).toBe(expected);
  });
});

describe("trading loop", () => {
  it("opens with a stop attached, sized so the stop loses 1% of the account, once per candle", async () => {
    const f = fake();
    const r = await tradeTick(cfg, {}, deps(f.ex, 201));
    expect(f.orders).toHaveLength(1);
    const o = f.orders[0]!;
    expect(o).toMatchObject({ symbol: "BTCUSDT", side: 1, reduceOnly: false, linkId: `fb-BTCUSDT-${200 * D}-o` });
    const stopDist = 110 - Number(o.stop);
    expect(stopDist).toBeGreaterThan(0);
    // 1% of $3000, plus at most half a price tick per unit from rounding the stop
    expect(Number(o.qty) * stopDist).toBeLessThanOrEqual(30 + Number(o.qty) * 0.05 + 1e-6);
    expect(Number(o.qty) * stopDist).toBeGreaterThan(29);
    expect(f.leverage).toEqual([3]);
    expect(r.state.BTCUSDT).toMatchObject({ side: 1, lastBar: 200 * D });
    expect(r.alerts[0]).toMatch(/^Opened LONG BTCUSDT/);

    const again = await tradeTick(cfg, r.state, deps(f.ex, 201));
    expect(f.orders).toHaveLength(1);
    expect(again.alerts).toEqual([]);
  });

  it("detects a stop-out, blocks that direction, and can still take the other side", async () => {
    const f = fake();
    const opened = await tradeTick(cfg, {}, deps(f.ex, 201));
    f.pos = { side: 0, qty: 0, entryPx: 0 }; // the exchange's stop-loss fired
    const r = await tradeTick(cfg, opened.state, deps(f.ex, 206));
    expect(r.alerts[0]).toBe("Stopped out of LONG BTCUSDT");
    // price is now far below the 20-day low: the short breakout is a different direction, so allowed
    expect(f.orders[1]).toMatchObject({ side: -1, reduceOnly: false });
    expect(Number(f.orders[1]!.stop)).toBeGreaterThan(60);
    expect(r.state.BTCUSDT).toMatchObject({ side: -1, blocked: 0 });
  });

  it("closes with a reduce-only order when the strategy exits", async () => {
    const f = fake({ side: 1, qty: 0.5, entryPx: 110, stop: 1 });
    const state: TradeState = { BTCUSDT: { lastBar: 203 * D, side: 1, blocked: 0 } };
    const r = await tradeTick(cfg, state, deps(f.ex, 206));
    expect(f.orders[0]).toMatchObject({ side: -1, qty: "0.500", reduceOnly: true, linkId: `fb-BTCUSDT-${205 * D}-c` });
    expect(f.orders[0]!.stop).toBeUndefined();
    expect(r.alerts[0]).toMatch(/^Closed LONG BTCUSDT/);
    // the same collapse is a breakout below the 20-day low, so it then goes short
    expect(f.orders[1]).toMatchObject({ side: -1, reduceOnly: false });
  });

  it("catches up on candles missed while the PC was off", async () => {
    const f = fake();
    const state: TradeState = { BTCUSDT: { lastBar: 199 * D, side: 0, blocked: 0 } };
    const r = await tradeTick(cfg, state, deps(f.ex, 203)); // the breakout candle (200) was missed
    expect(f.orders[0]).toMatchObject({ side: 1, reduceOnly: false, linkId: `fb-BTCUSDT-${202 * D}-o` });
    expect(r.state.BTCUSDT).toMatchObject({ side: 1, lastBar: 202 * D });
  });

  it("does not jump into an old trend on its very first run", async () => {
    const f = fake();
    await tradeTick(cfg, {}, deps(f.ex, 203));
    expect(f.orders).toEqual([]);
  });

  it("refuses to trade a symbol whose position it did not open", async () => {
    const f = fake({ side: -1, qty: 2, entryPx: 100 });
    const r = await tradeTick(cfg, {}, deps(f.ex, 203));
    expect(f.orders).toEqual([]);
    expect(r.alerts[0]).toMatch(/Bybit shows SHORT 2 but the bot expected FLAT/);
  });

  it("skips an order below the exchange minimum instead of rounding up", async () => {
    const f = fake(undefined, 0.5);
    const r = await tradeTick(cfg, {}, deps(f.ex, 201));
    expect(f.orders).toEqual([]);
    expect(r.alerts[0]).toMatch(/below Bybit's minimum/);
    expect(r.state.BTCUSDT).toMatchObject({ side: 0, lastBar: 200 * D });
  });

  it("respects the equity cap", async () => {
    const big = fake(undefined, 1_000_000);
    await tradeTick({ ...cfg, equityCap: 3000 }, {}, deps(big.ex, 201));
    const small = fake();
    await tradeTick(cfg, {}, deps(small.ex, 201));
    expect(big.orders[0]!.qty).toBe(small.orders[0]!.qty);
  });

  it("sends nothing and keeps state unchanged in a dry run", async () => {
    const f = fake();
    const r = await tradeTick(cfg, {}, deps(f.ex, 201, false));
    expect(f.orders).toEqual([]);
    expect(f.leverage).toEqual([]);
    expect(r.state).toEqual({});
    expect(r.alerts[0]).toMatch(/^Would open LONG BTCUSDT/);
    expect(r.lines[0]).toContain("DRY RUN");
  });
});

describe("bybit trading client", () => {
  const env = { BYBIT_TEST_KEY: "key", BYBIT_TEST_SECRET: "sec" };

  it("only knows the fake-money hosts and needs keys", () => {
    expect(() => bybitExchange({ ...env, BYBIT_TRADE_ENV: "mainnet" })).toThrow(/testnet.*demo/);
    expect(() => bybitExchange({ ...env, BYBIT_TRADE_ENV: "live" })).toThrow();
    expect(() => bybitExchange({})).toThrow(/BYBIT_TEST_KEY/);
    expect(bybitExchange(env).marketBase).toBe("https://api-testnet.bybit.com");
    expect(bybitExchange({ ...env, BYBIT_TRADE_ENV: "demo" }).marketBase).toBe("https://api.bybit.com");
  });

  it("sends a signed market order with the stop-loss, and treats a repeated link id as done", async () => {
    const calls: { url: string; init: Parameters<Http>[1] }[] = [];
    let code = 0;
    const http: Http = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ retCode: code, retMsg: code ? "dup" : "OK", result: {} }) };
    };
    const ex = bybitExchange(env, http, () => 1_700_000_000_000);
    const o: OrderReq = { symbol: "BTCUSDT", side: -1, qty: "0.005", reduceOnly: false, stop: "58685.5", linkId: "fb-BTCUSDT-1-o" };
    expect(await ex.order(o)).toBe("placed");
    const { url, init } = calls[0]!;
    expect(url).toBe("https://api-testnet.bybit.com/v5/order/create");
    expect(JSON.parse(init!.body!)).toEqual({
      category: "linear", symbol: "BTCUSDT", side: "Sell", orderType: "Market", qty: "0.005", reduceOnly: false,
      positionIdx: 0, orderLinkId: "fb-BTCUSDT-1-o", stopLoss: "58685.5", slTriggerBy: "MarkPrice",
    });
    expect(init!.headers!["X-BAPI-SIGN"]).toBe(sign("sec", 1_700_000_000_000, "key", 5000, init!.body!));
    expect(init!.headers!["X-BAPI-API-KEY"]).toBe("key");
    code = 110072;
    expect(await ex.order(o)).toBe("duplicate");
  });

  it("reads positions and equity, and reports errors without the secret", async () => {
    const reply = (result: unknown, retCode = 0, retMsg = "OK"): Http => async () => ({ ok: true, status: 200, json: async () => ({ retCode, retMsg, result }) });
    const at = (h: Http) => bybitExchange(env, h, () => 1);
    expect(await at(reply({ list: [{ side: "Sell", size: "0.005", avgPrice: "52483.1", stopLoss: "58685.5", positionIdx: 0 }] })).position("BTCUSDT"))
      .toEqual({ side: -1, qty: 0.005, entryPx: 52483.1, stop: 58685.5 });
    expect(await at(reply({ list: [{ side: "", size: "0", avgPrice: "0", stopLoss: "", positionIdx: 0 }] })).position("BTCUSDT")).toEqual({ side: 0, qty: 0, entryPx: 0 });
    await expect(at(reply({ list: [{ side: "Buy", size: "1", avgPrice: "1", stopLoss: "", positionIdx: 1 }] })).position("BTCUSDT")).rejects.toThrow(/hedge mode/);
    expect(await at(reply({ list: [{ totalEquity: "10234.5" }] })).equity()).toBe(10234.5);
    const err = await at(reply({}, 10003, "API key is invalid.")).equity().catch((e: Error) => String(e));
    expect(err).toContain("API key is invalid");
    expect(err).not.toContain("sec");
  });
});

describe("order test", () => {
  it("opens the smallest position with a stop, then closes it", async () => {
    const f = fake();
    f.ex.instrument = async () => ({ qtyStep: "0.1", minQty: 0.1, tick: "0.010" });
    const lines = await orderTest(f.ex, "SOLUSDT", 57.7, { now: 5, waitMs: 0 });
    expect(f.leverage).toEqual([1]);
    expect(f.orders).toEqual([
      { symbol: "SOLUSDT", side: 1, qty: "0.2", reduceOnly: false, stop: "51.93", linkId: "fb-test-5-o" }, // 0.1 is under $6
      { symbol: "SOLUSDT", side: -1, qty: "0.2", reduceOnly: true, linkId: "fb-test-5-c" },
    ]);
    expect(lines.at(-1)).toMatch(/^PASSED/);
  });

  it("will not touch a coin that already has a position", async () => {
    const f = fake({ side: -1, qty: 3, entryPx: 60 });
    await expect(orderTest(f.ex, "SOLUSDT", 57.7, { waitMs: 0 })).rejects.toThrow(/already has a SHORT position/);
    expect(f.orders).toEqual([]);
  });

  it("says so plainly when the account has no test funds", async () => {
    const f = fake(undefined, 0);
    await expect(orderTest(f.ex, "SOLUSDT", 57.7, { waitMs: 0 })).rejects.toThrow(/holds \$0\.00.*add test funds/);
    expect(f.orders).toEqual([]);
  });

  it("fails loudly if the stop-loss did not attach or the close did not go through", async () => {
    const noStop = fake();
    noStop.ex.order = async (o) => {
      noStop.pos = o.reduceOnly ? { side: 0, qty: 0, entryPx: 0 } : { side: 1, qty: Number(o.qty), entryPx: 57.7 };
      return "placed";
    };
    expect((await orderTest(noStop.ex, "SOLUSDT", 57.7, { waitMs: 0 })).at(-1)).toMatch(/^FAILED/);

    const stuck = fake();
    stuck.ex.order = async (o) => {
      if (!o.reduceOnly) stuck.pos = { side: 1, qty: Number(o.qty), entryPx: 57.7, stop: 51.93 };
      return "placed";
    };
    await expect(orderTest(stuck.ex, "SOLUSDT", 57.7, { waitMs: 0 })).rejects.toThrow(/did not close; close it by hand/);
  });
});
