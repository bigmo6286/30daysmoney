import { describe, expect, it } from "vitest";
import { DEFAULTS, combine, run, stats } from "../src/backtest.js";
import { fundingHistory, intervalMs, klines, type Fetch } from "../src/bybit.js";
import { atr, ema, highest, lowest, rsi, sma, stdev } from "../src/indicators.js";
import { strategies, type Signal, type Strategy } from "../src/strategies.js";
import type { Bar, Side } from "../src/types.js";

const H = 3_600_000;
const bar = (i: number, o: number, h: number, l: number, c: number): Bar => ({ t: i * H, o, h, l, c, v: 1 });
const flat = (i: number, p: number): Bar => bar(i, p, p, p, p);

/** A strategy that follows a fixed script of signals, one per bar. */
const script = (plan: (Signal | undefined)[]): Strategy => ({
  name: "script", about: "", warmup: 0,
  prepare: () => (i: number, side: Side) => plan[i] ?? { target: side },
});

const opts = { ...DEFAULTS, intervalMs: H, equity0: 1000, fee: 0.001, slip: 0, risk: 0.01, maxLev: 3 };

describe("indicators", () => {
  it("match hand-computed values", () => {
    expect(sma([1, 2, 3, 4], 2)).toEqual([NaN, 1.5, 2.5, 3.5]);
    expect(ema([1, 2, 3, 4], 2)[3]).toBeCloseTo(3.5, 10); // seed 1.5, k=2/3: 2.5, 3.5
    expect(stdev([1, 3, 1, 3], 2)).toEqual([NaN, 1, 1, 1]);
    expect(highest([1, 5, 2, 3], 2)).toEqual([NaN, 5, 5, 3]);
    expect(lowest([1, 5, 2, 3], 2)).toEqual([NaN, 1, 2, 2]);
    expect(atr([bar(0, 10, 12, 9, 11), bar(1, 11, 15, 11, 14), bar(2, 14, 14, 10, 10)], 2)).toEqual([NaN, 3.5, 3.75]);
    expect(rsi([1, 2, 3, 4], 2)[3]).toBe(100);
    expect(rsi([4, 3, 2, 1], 2)[3]).toBe(0);
  });
});

describe("backtest engine", () => {
  it("fills at the next open and charges a fee on each side", () => {
    const bars = [flat(0, 100), flat(1, 100), flat(2, 110), flat(3, 110)];
    const r = run(bars, [], script([{ target: 1 }, undefined, { target: 0 }]), opts);
    // 1x of $1000 at 100 = 10 units; entry fee 1, exit at 110: +100 gross, exit fee 1.1
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]!.entryT).toBe(1 * H);
    expect(r.trades[0]!.pnl).toBeCloseTo(100 - 1 - 1.1, 8);
    expect(r.equity[3]).toBeCloseTo(1000 + 97.9, 8);
    expect(r.fees).toBeCloseTo(2.1, 8);
  });

  it("sizes by the stop so a stop-out loses the risk fraction, and blocks re-entry", () => {
    const bars = [flat(0, 100), flat(1, 100), bar(2, 100, 100, 94, 96), flat(3, 96), flat(4, 96)];
    const long: Signal = { target: 1, stopDist: 5 };
    const r = run(bars, [], script([long, long, long, long, long]), { ...opts, fee: 0 });
    // risk $10 over a $5 stop = 2 units; stopped at 95
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ qty: 2, exitPx: 95, reason: "stop" });
    expect(r.trades[0]!.pnl).toBeCloseTo(-10, 8);
    expect(r.open).toBeNull(); // still asking for long, but blocked after the stop
    expect(r.pending).toBeNull();
  });

  it("fills a gapped stop at the open, not at the stop price", () => {
    const bars = [flat(0, 100), flat(1, 100), bar(2, 90, 91, 89, 90), flat(3, 90)];
    const r = run(bars, [], script([{ target: -1, stopDist: 5 }, undefined, undefined]), { ...opts, fee: 0 });
    expect(r.trades).toHaveLength(0); // short: a fall is profit, no stop
    const up = [flat(0, 100), flat(1, 100), bar(2, 110, 111, 109, 110), flat(3, 110)];
    const r2 = run(up, [], script([{ target: -1, stopDist: 5 }, undefined, undefined]), { ...opts, fee: 0 });
    expect(r2.trades[0]).toMatchObject({ exitPx: 110, reason: "stop" });
    expect(r2.trades[0]!.pnl).toBeCloseTo(-20, 8);
  });

  it("caps leverage", () => {
    const bars = [flat(0, 100), flat(1, 100), flat(2, 100)];
    const r = run(bars, [], script([{ target: 1, stopDist: 0.01 }]), { ...opts, fee: 0 });
    expect(r.open!.qty).toBeCloseTo(30, 8); // 3x of $1000 at 100
  });

  it("makes longs pay positive funding and shorts receive it", () => {
    const bars = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 100)];
    const funding = [{ t: 2 * H, rate: 0.01 }];
    const long = run(bars, funding, script([{ target: 1 }]), { ...opts, fee: 0 });
    expect(long.funding).toBeCloseTo(10, 8);
    expect(long.equity[3]).toBeCloseTo(990, 8);
    const short = run(bars, funding, script([{ target: -1 }]), { ...opts, fee: 0 });
    expect(short.equity[3]).toBeCloseTo(1010, 8);
  });

  it("ignores signals before tradeFrom", () => {
    const bars = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 100)];
    const r = run(bars, [], script([{ target: 1 }, { target: 1 }, { target: 1 }, { target: 1 }]), { ...opts, tradeFrom: 3 * H });
    expect(r.open!.entryT).toBe(3 * H); // bar 2 closes at 3h, fills at bar 3's open
  });

  it("reports stats and combines accounts", () => {
    const bars = [flat(0, 100), flat(1, 100), flat(2, 80), flat(3, 120)];
    const r = run(bars, [], script([{ target: 1 }]), { ...opts, fee: 0 });
    const s = stats(r, 1000, H);
    expect(s.ret).toBeCloseTo(0.2, 8);
    expect(s.maxDD).toBeCloseTo(0.2, 8);
    expect(combine([r, r]).equity[3]).toBeCloseTo(2400, 8);
    expect(stats(r, 1000, H, 3).ret).toBeCloseTo(0.5, 8); // 800 -> 1200
  });
});

describe("strategies", () => {
  // Random walk with ranges, deterministic.
  let seed = 7;
  const rnd = (): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const bars: Bar[] = [];
  let p = 100;
  for (let i = 0; i < 1500; i++) {
    const o = p;
    const c = Math.max(1, o * (1 + (rnd() - 0.5) * 0.04));
    bars.push(bar(i, o, Math.max(o, c) * (1 + rnd() * 0.01), Math.min(o, c) * (1 - rnd() * 0.01), c));
    p = c;
  }

  for (const strat of strategies(6)) {
    it(`${strat.name} never looks ahead`, () => {
      const full = strat.prepare(bars);
      for (const i of [strat.warmup, 700, 1100, 1498]) {
        const cut = strat.prepare(bars.slice(0, i + 1));
        for (const side of [-1, 0, 1] as Side[]) expect(cut(i, side)).toEqual(full(i, side));
      }
    });

    it(`${strat.name} runs end to end with finite equity`, () => {
      const r = run(bars, [], strat, { ...DEFAULTS, intervalMs: 4 * H });
      expect(r.equity).toHaveLength(bars.length);
      expect(r.equity.every((e) => Number.isFinite(e) && e > 0)).toBe(true);
      if (strat.name !== "buy-hold") expect(r.trades.length).toBeGreaterThan(3);
    });
  }
});

describe("bybit client", () => {
  it("pages backwards, sorts oldest first and drops the forming candle", async () => {
    const now = 2500 * H;
    const all = Array.from({ length: 2501 }, (_, i) => [String(i * H), "1", "2", "0.5", "1.5", "10", "0"]);
    const urls: string[] = [];
    const f: Fetch = async (url) => {
      urls.push(url);
      const q = new URL(url).searchParams;
      const list = all.filter((r) => Number(r[0]) >= Number(q.get("start")) && Number(r[0]) <= Number(q.get("end"))).reverse().slice(0, 1000);
      return { ok: true, status: 200, json: async () => ({ retCode: 0, retMsg: "OK", result: { list } }) };
    };
    const bars = await klines("BTCUSDT", "60", 0, now, f);
    expect(urls).toHaveLength(3);
    expect(bars).toHaveLength(2500); // candle 2500 opens at `now` and is not closed
    expect(bars[0]!.t).toBe(0);
    expect(bars[2499]).toEqual({ t: 2499 * H, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 });
  });

  it("reads funding and surfaces API errors", async () => {
    const ok: Fetch = async () => ({ ok: true, status: 200, json: async () => ({ retCode: 0, retMsg: "OK", result: { list: [
      { fundingRate: "0.0001", fundingRateTimestamp: "200" }, { fundingRate: "-0.0002", fundingRateTimestamp: "100" }] } }) });
    expect(await fundingHistory("BTCUSDT", 0, 1000, ok)).toEqual([{ t: 100, rate: -0.0002 }, { t: 200, rate: 0.0001 }]);
    expect(intervalMs("240")).toBe(4 * H);
    expect(intervalMs("D")).toBe(24 * H);
    expect(() => intervalMs("x")).toThrow();
  });
});

describe("paper alerts", async () => {
  const { tick } = await import("../src/paper.js");
  const { notify } = await import("../src/notify.js");

  // 4h bars: flat at 100 for 200 bars, then a breakout above the 20-day high, then a crash through the stop.
  const D = 4 * H;
  const mk = (n: number): Bar[] => Array.from({ length: n }, (_, i) => {
    const p = i < 200 ? 100 + (i % 2) : i < 204 ? 110 : 60;
    return { t: i * D, o: p, h: p + 1, l: p - 1, c: p, v: 1 };
  });
  const load = (n: number) => async (symbol: string, interval: string) => ({ symbol, interval, fetchedAt: 0, bars: mk(n), funding: [] });
  const fresh = { strategy: "donchian", symbols: ["BTCUSDT"], interval: "240", equity0: 1000, risk: 0.01, maxLev: 3, startedAt: 150 * D, reported: {}, seeded: false };

  it("stays quiet on the first tick, then reports an open and a stop-out once each", async () => {
    const first = await tick(fresh, load(200));
    expect(first.alerts).toEqual([]);
    expect(first.state.seeded).toBe(true);

    const opened = await tick(first.state, load(203));
    expect(opened.alerts).toHaveLength(3);
    expect(opened.alerts[1]).toMatch(/^Opened LONG BTCUSDT at 110\.02, size \$\d+\.\d\d, stop \d+\.\d\d \(risk \$10\.00\)$/);
    expect((await tick(opened.state, load(203))).alerts).toEqual([]);

    const stopped = await tick(opened.state, load(206));
    expect(stopped.alerts[1]).toMatch(/^Closed LONG BTCUSDT at 59\.99 \(stop hit\): -\$/);
    expect((await tick(stopped.state, load(206))).alerts).toEqual([]);
  });

  it("does not alert old events when the saved state is lost", async () => {
    const r = await tick(fresh, load(206));
    expect(r.alerts).toEqual([]);
    expect(r.state.reported).toEqual({ BTCUSDT: 1 });
  });

  it("sends to the owner chat, skips when unconfigured, and throws without leaking the token", async () => {
    const calls: { url: string; body: string }[] = [];
    const post = async (url: string, init: { body: string }) => (calls.push({ url, body: init.body }), { ok: true, status: 200 });
    expect(await notify("hi", {}, post)).toBe(false);
    expect(await notify("hi", { SHOP_TG_TOKEN: "1:abc", TG_OWNER_ID: "42" }, post)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.telegram.org/bot1:abc/sendMessage");
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ chat_id: "42", text: "hi" });
    const err = await notify("hi", { SHOP_TG_TOKEN: "1:abc", TG_OWNER_ID: "42" }, async () => ({ ok: false, status: 401 })).catch((e: Error) => e);
    expect(String(err)).toContain("401");
    expect(String(err)).not.toContain("abc");
  });
});
