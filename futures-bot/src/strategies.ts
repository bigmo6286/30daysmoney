import { atr, ema, highest, lowest, rsi, sma, stdev } from "./indicators.js";
import type { Bar, Side } from "./types.js";

export interface Signal {
  /** Direction to hold from the next bar's open. */
  target: Side;
  /**
   * Distance from the entry price to the stop. Also sets the position size:
   * a stop-out loses the configured risk fraction of equity. Without it the
   * position is 1x equity and has no stop.
   */
  stopDist?: number;
}

export interface Strategy {
  name: string;
  about: string;
  /** Bars needed before the first signal. */
  warmup: number;
  /**
   * Precompute indicators, then answer per bar. The answer for bar i may use
   * bars 0..i only (bar i has closed), plus the side currently held.
   */
  prepare(bars: Bar[]): (i: number, side: Side) => Signal;
}

/** Typical one-day price range, estimated from the bars. */
function dayAtr(bars: Bar[], bpd: number): number[] {
  const n = Math.max(14, Math.round(14 * bpd));
  return atr(bars, n).map((a) => a * Math.sqrt(bpd));
}

const closes = (bars: Bar[]): number[] => bars.map((b) => b.c);

/**
 * All lookbacks are in days and converted with bpd (bars per day), so the same
 * strategy means the same thing on 1h and 4h candles. The numbers are textbook
 * defaults; none were tuned on the data the backtest reports.
 */
export function strategies(bpd: number): Strategy[] {
  const days = (d: number): number => Math.max(2, Math.round(d * bpd));
  const atrWarm = Math.max(14, Math.round(14 * bpd)) + 1;

  const donchian: Strategy = {
    name: "donchian",
    about: "Breakout: enter on a 20-day high/low, exit on a 10-day low/high, stop 2 daily ranges away",
    warmup: Math.max(days(20), atrWarm) + 1,
    prepare(bars) {
      const hs = bars.map((b) => b.h);
      const ls = bars.map((b) => b.l);
      const hi = highest(hs, days(20));
      const lo = lowest(ls, days(20));
      const xhi = highest(hs, days(10));
      const xlo = lowest(ls, days(10));
      const d = dayAtr(bars, bpd);
      return (i, side) => {
        const c = bars[i]!.c;
        const up = c > hi[i - 1]!;
        const dn = c < lo[i - 1]!;
        const stopDist = 2 * d[i]!;
        if (side === 1) return { target: dn ? -1 : c < xlo[i - 1]! ? 0 : 1, stopDist };
        if (side === -1) return { target: up ? 1 : c > xhi[i - 1]! ? 0 : -1, stopDist };
        return { target: up ? 1 : dn ? -1 : 0, stopDist };
      };
    },
  };

  const emaTrend: Strategy = {
    name: "ema-trend",
    about: "Trend: long while the 10-day average is above the 40-day average, short while below, stop 3 daily ranges away",
    warmup: Math.max(days(40), atrWarm) + 1,
    prepare(bars) {
      const c = closes(bars);
      const fast = ema(c, days(10));
      const slow = ema(c, days(40));
      const d = dayAtr(bars, bpd);
      return (i) => ({ target: fast[i]! > slow[i]! ? 1 : -1, stopDist: 3 * d[i]! });
    },
  };

  const tsmom: Strategy = {
    name: "momentum",
    about: "Momentum: long if price is above where it was 30 days ago, short if below, stop 3 daily ranges away",
    warmup: Math.max(days(30), atrWarm) + 1,
    prepare(bars) {
      const L = days(30);
      const d = dayAtr(bars, bpd);
      return (i) => ({ target: bars[i]!.c > bars[i - L]!.c ? 1 : -1, stopDist: 3 * d[i]! });
    },
  };

  const meanRev: Strategy = {
    name: "mean-revert",
    about: "Fade: buy 2 deviations below the 2-day average with RSI under 30 (sell the mirror), exit at the average, stop 1.5 daily ranges away",
    warmup: Math.max(Math.max(20, days(2)), atrWarm) + 1,
    prepare(bars) {
      const c = closes(bars);
      const n = Math.max(20, days(2));
      const mean = sma(c, n);
      const sd = stdev(c, n);
      const r = rsi(c, 14);
      const d = dayAtr(bars, bpd);
      return (i, side) => {
        const z = sd[i]! > 0 ? (c[i]! - mean[i]!) / sd[i]! : 0;
        const stopDist = 1.5 * d[i]!;
        if (side === 1) return { target: z >= 0 ? 0 : 1, stopDist };
        if (side === -1) return { target: z <= 0 ? 0 : -1, stopDist };
        return { target: z < -2 && r[i]! < 30 ? 1 : z > 2 && r[i]! > 70 ? -1 : 0, stopDist };
      };
    },
  };

  const buyHold: Strategy = {
    name: "buy-hold",
    about: "Benchmark: hold 1x long the whole time, no stop",
    warmup: 1,
    prepare: () => () => ({ target: 1 }),
  };

  return [donchian, emaTrend, tsmom, meanRev, buyHold];
}
