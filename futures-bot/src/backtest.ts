import type { Signal, Strategy } from "./strategies.js";
import type { Bar, Funding, Side } from "./types.js";

export interface Opts {
  intervalMs: number;
  /** Starting equity in USDT. */
  equity0: number;
  /** Fraction of equity lost if a trade hits its stop. */
  risk: number;
  /** Cap on position size as a multiple of equity. */
  maxLev: number;
  /** Fee per side as a fraction of notional (Bybit taker: 0.055%). */
  fee: number;
  /** Slippage per fill as a fraction of price. */
  slip: number;
  /** Only act on bars that close at or after this time (earlier bars are warm-up). */
  tradeFrom?: number;
}

export const DEFAULTS = { equity0: 1000, risk: 0.01, maxLev: 3, fee: 0.00055, slip: 0.0002 };

export interface Trade {
  side: Side;
  entryT: number;
  entryPx: number;
  exitT: number;
  exitPx: number;
  qty: number;
  /** Net of both fees and funding. */
  pnl: number;
  reason: "signal" | "stop";
}

export interface Open {
  side: Side;
  qty: number;
  entryT: number;
  entryPx: number;
  stop?: number;
  /** Entry fee plus funding paid so far. */
  costs: number;
}

export interface Result {
  times: number[];
  /** Equity at each bar's close, open position marked to market. */
  equity: number[];
  trades: Trade[];
  open: Open | null;
  /** Order waiting for the next bar's open (what a live bot would send now). */
  pending: Signal | null;
  fees: number;
  /** Funding paid (negative means received). */
  funding: number;
}

/**
 * Bar-by-bar simulation. A signal is computed when a bar closes and filled at
 * the next bar's open, so nothing uses information from the future. Stops fill
 * inside the bar at the stop price, or at the open if price gapped through it.
 * After a stop-out the same direction stays blocked until the strategy stops
 * asking for it, so a trade is not re-entered straight after being stopped.
 */
export function run(bars: Bar[], funding: Funding[], strat: Strategy, opts: Opts): Result {
  const sig = strat.prepare(bars);
  const res: Result = { times: [], equity: [], trades: [], open: null, pending: null, fees: 0, funding: 0 };
  let cash = opts.equity0;
  let pos: Open | null = null;
  // Read through a function: close() and open() reassign pos, which the type checker cannot follow.
  const cur = (): Open | null => pos;
  let pending: Signal | null = null;
  let blocked: Side = 0;
  let fi = 0;

  const close = (px: number, t: number, reason: Trade["reason"]): void => {
    if (!pos) return;
    const fill = px * (1 - pos.side * opts.slip);
    const fee = pos.qty * fill * opts.fee;
    const gross = pos.side * pos.qty * (fill - pos.entryPx);
    cash += gross - fee;
    res.fees += fee;
    res.trades.push({
      side: pos.side, entryT: pos.entryT, entryPx: pos.entryPx, exitT: t, exitPx: fill,
      qty: pos.qty, pnl: gross - fee - pos.costs, reason,
    });
    pos = null;
  };

  const open = (side: Side, px: number, t: number, stopDist?: number): void => {
    if (cash <= 0) return;
    if (stopDist !== undefined && !(stopDist > 0)) return;
    const fill = px * (1 + side * opts.slip);
    let qty = stopDist !== undefined ? (cash * opts.risk) / stopDist : cash / fill;
    qty = Math.min(qty, (cash * opts.maxLev) / fill);
    const fee = qty * fill * opts.fee;
    cash -= fee;
    res.fees += fee;
    pos = {
      side, qty, entryT: t, entryPx: fill, costs: fee,
      stop: stopDist !== undefined ? fill - side * stopDist : undefined,
    };
  };

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;

    // Funding settled up to this bar's open is paid by the position held into it.
    while (fi < funding.length && funding[fi]!.t <= bar.t) {
      const f = funding[fi++]!;
      const p = cur();
      if (p && f.t > bar.t - opts.intervalMs) {
        const pay = p.side * p.qty * bar.o * f.rate;
        cash -= pay;
        p.costs += pay;
        res.funding += pay;
      }
    }

    if (pending) {
      const want: Signal = pending;
      pending = null;
      const held: Side = cur()?.side ?? 0;
      if (want.target !== held) {
        close(bar.o, bar.t, "signal");
        if (want.target !== 0) open(want.target, bar.o, bar.t, want.stopDist);
      }
    }

    const p = cur();
    if (p) {
      if (p.stop !== undefined) {
        const hit = p.side === 1 ? bar.l <= p.stop : bar.h >= p.stop;
        if (hit) {
          blocked = p.side;
          close(p.side === 1 ? Math.min(p.stop, bar.o) : Math.max(p.stop, bar.o), bar.t, "stop");
        }
      }
    }

    const live = cur();
    res.times.push(bar.t);
    res.equity.push(cash + (live ? live.side * live.qty * (bar.c - live.entryPx) : 0));
    if (cash <= 0) break;

    const closesAt = bar.t + opts.intervalMs;
    if (i >= strat.warmup && (opts.tradeFrom === undefined || closesAt >= opts.tradeFrom)) {
      const held: Side = live ? live.side : 0;
      const s = sig(i, held);
      if (s.target !== blocked) blocked = 0;
      const target: Side = s.target === blocked ? 0 : s.target;
      if (target !== held) pending = { ...s, target };
    }
  }

  res.open = pos;
  res.pending = pending;
  return res;
}

export interface Stats {
  ret: number;
  cagr: number;
  maxDD: number;
  sharpe: number;
  trades: number;
  winRate: number;
  /** Gross wins divided by gross losses. */
  profitFactor: number;
}

const YEAR_MS = 365 * 24 * 3600 * 1000;

/** Performance of the equity curve from index `from` onward. */
export function stats(r: Pick<Result, "times" | "equity" | "trades">, equity0: number, intervalMs: number, from = 0): Stats {
  const eq = r.equity.slice(from);
  const base = from > 0 ? r.equity[from - 1]! : equity0;
  const last = eq[eq.length - 1] ?? base;
  const years = (eq.length * intervalMs) / YEAR_MS;
  let peak = base;
  let maxDD = 0;
  let prev = base;
  let sum = 0;
  let sq = 0;
  for (const e of eq) {
    peak = Math.max(peak, e);
    maxDD = Math.max(maxDD, peak > 0 ? 1 - e / peak : 1);
    const x = prev > 0 ? e / prev - 1 : 0;
    sum += x;
    sq += x * x;
    prev = e;
  }
  const mean = eq.length ? sum / eq.length : 0;
  const sd = eq.length ? Math.sqrt(Math.max(0, sq / eq.length - mean * mean)) : 0;
  const t0 = r.times[from] ?? Infinity;
  const trades = r.trades.filter((t) => t.entryT >= t0);
  const wins = trades.filter((t) => t.pnl > 0);
  const won = wins.reduce((a, t) => a + t.pnl, 0);
  const lost = trades.reduce((a, t) => a + (t.pnl < 0 ? -t.pnl : 0), 0);
  return {
    ret: last / base - 1,
    cagr: years > 0 && last > 0 ? (last / base) ** (1 / years) - 1 : -1,
    maxDD,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(YEAR_MS / intervalMs) : 0,
    trades: trades.length,
    winRate: trades.length ? wins.length / trades.length : 0,
    profitFactor: lost > 0 ? won / lost : won > 0 ? Infinity : 0,
  };
}

/** Add up per-symbol results that share the same bar times into one account. */
export function combine(results: Result[]): Pick<Result, "times" | "equity" | "trades" | "fees" | "funding"> {
  const n = Math.min(...results.map((r) => r.equity.length));
  const times = results[0]!.times.slice(0, n);
  const equity = times.map((_, i) => results.reduce((a, r) => a + r.equity[i]!, 0));
  return {
    times,
    equity,
    trades: results.flatMap((r) => r.trades).sort((a, b) => a.entryT - b.entryT),
    fees: results.reduce((a, r) => a + r.fees, 0),
    funding: results.reduce((a, r) => a + r.funding, 0),
  };
}
