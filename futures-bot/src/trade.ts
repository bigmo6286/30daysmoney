import { join } from "node:path";
import { intervalMs, klines } from "./bybit.js";
import { DATA_DIR, readJson, writeJson } from "./data.js";
import { floorTo, roundTo, type Exchange } from "./exchange.js";
import { notify } from "./notify.js";
import { strategies } from "./strategies.js";
import type { Bar, Side } from "./types.js";

// Places the strategy's orders on a Bybit fake-money account. The exchange is the source of
// truth for what is held; the saved state only remembers which candle was last acted on, what
// the bot believes it holds (to notice stop-outs and outside changes), and blocked directions.

export interface TradeConfig {
  strategy: string;
  symbols: string[];
  interval: string;
  risk: number;
  maxLev: number;
  /** Size positions as if the account held at most this much (test accounts are often huge). */
  equityCap?: number;
}

export interface SymbolState {
  /** Open time of the last candle acted on. */
  lastBar: number;
  /** Side the bot believes it holds. */
  side: Side;
  /** Direction that was just stopped out and may not be re-entered yet. */
  blocked: Side;
}

export type TradeState = Record<string, SymbolState>;

export interface TradeDeps {
  ex: Exchange;
  candles: (symbol: string, interval: string, startMs: number, endMs: number, base: string) => Promise<Bar[]>;
  /** False prints what would be sent without sending anything or changing state. */
  send: boolean;
  now?: number;
}

const dir = (s: number): string => (s > 0 ? "LONG" : s < 0 ? "SHORT" : "FLAT");
const usd = (x: number): string => `$${x.toFixed(2)}`;

export async function tradeTick(cfg: TradeConfig, state: TradeState, deps: TradeDeps): Promise<{ lines: string[]; alerts: string[]; state: TradeState }> {
  const { ex, send } = deps;
  const now = deps.now ?? Date.now();
  const step = intervalMs(cfg.interval);
  const strat = strategies(86_400_000 / step).find((s) => s.name === cfg.strategy);
  if (!strat) throw new Error(`unknown strategy "${cfg.strategy}"`);
  const lines: string[] = [];
  const alerts: string[] = [];
  const next: TradeState = { ...state };
  const does = send ? "" : "would have ";
  let equity: number | undefined;

  for (const symbol of cfg.symbols) {
    const st: SymbolState = { ...(state[symbol] ?? { lastBar: 0, side: 0, blocked: 0 }) };
    const pos = await ex.position(symbol);

    if (st.side !== 0 && pos.side === 0) {
      // Held a position, now flat, and the bot did not close it: the stop-loss fired.
      alerts.push(`Stopped out of ${dir(st.side)} ${symbol}`);
      st.blocked = st.side;
      st.side = 0;
    } else if (pos.side !== st.side) {
      const msg = `${symbol}: Bybit shows ${dir(pos.side)} ${pos.qty} but the bot expected ${dir(st.side)}; not trading it until they match (close that position on Bybit)`;
      lines.push(`  ${msg}`);
      alerts.push(msg);
      next[symbol] = st;
      continue;
    }

    const bars = await deps.candles(symbol, cfg.interval, now - (strat.warmup + 10) * step, now, ex.marketBase);
    const i = bars.length - 1;
    const bar = bars[i];
    if (!bar || i < strat.warmup) throw new Error(`${symbol}: only ${bars.length} candles on Bybit ${ex.env}, need ${strat.warmup + 1}`);
    let held: Side = pos.side;
    let note = "";

    if (bar.t > st.lastBar) {
      // Normally one new candle. After a gap (PC off or asleep) walk every missed candle in
      // order, so a breakout that happened meanwhile is still taken, late, at today's price with
      // a fresh stop. The very first run looks at the latest candle only.
      const sig = strat.prepare(bars);
      let from = i;
      if (st.lastBar > 0) while (from > strat.warmup && bars[from - 1]!.t > st.lastBar) from--;
      let target: Side = pos.side;
      let s = sig(from, target);
      for (let j = from; j <= i; j++) {
        s = sig(j, target);
        if (s.target !== st.blocked) st.blocked = 0;
        target = s.target === st.blocked ? 0 : s.target;
      }

      if (target !== pos.side) {
        const inst = await ex.instrument(symbol);
        if (pos.side !== 0) {
          if (send) await ex.order({ symbol, side: pos.side === 1 ? -1 : 1, qty: floorTo(pos.qty, inst.qtyStep), reduceOnly: true, linkId: `fb-${symbol}-${bar.t}-c` });
          alerts.push(`${send ? "Closed" : "Would close"} ${dir(pos.side)} ${symbol} (exit signal): entered ${pos.entryPx}, last price ${bar.c}`);
          held = 0;
        }
        if (target !== 0) {
          const stopDist = s.stopDist;
          if (stopDist === undefined || !(stopDist > 0)) throw new Error(`${symbol}: strategy gave no stop distance; refusing to open without a stop`);
          equity ??= await ex.equity();
          const sleeve = Math.min(equity, cfg.equityCap ?? Infinity) / cfg.symbols.length;
          const qty = floorTo(Math.min((sleeve * cfg.risk) / stopDist, (sleeve * cfg.maxLev) / bar.c), inst.qtyStep);
          if (Number(qty) < inst.minQty) {
            note = `; ${dir(target)} signal skipped: size ${qty} is below Bybit's minimum ${inst.minQty} (account share ${usd(sleeve)} is too small for ${symbol})`;
            alerts.push(`${symbol}${note.slice(1)}`);
          } else {
            const stop = roundTo(bar.c - target * stopDist, inst.tick);
            if (send) {
              await ex.setLeverage(symbol, cfg.maxLev);
              await ex.order({ symbol, side: target as 1 | -1, qty, reduceOnly: false, stop, linkId: `fb-${symbol}-${bar.t}-o` });
            }
            alerts.push(`${send ? "Opened" : "Would open"} ${dir(target)} ${symbol}: ${qty} at about ${bar.c} (${usd(Number(qty) * bar.c)}), stop ${stop}, risk ${usd(Number(qty) * stopDist)}`);
            held = target;
          }
        }
      }
      st.side = held;
      st.lastBar = bar.t;
    }

    lines.push(`  ${symbol} ${bar.c}: ${held === pos.side
      ? (pos.side === 0 ? "flat" : `${dir(pos.side)} ${pos.qty} from ${pos.entryPx}${pos.stop !== undefined ? `, stop ${pos.stop}` : ", NO STOP SET"}`)
      : `${does}moved ${dir(pos.side)} -> ${dir(held)}`}${note}`);
    next[symbol] = st;
  }

  lines.unshift(`${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC  ${ex.env} ${cfg.strategy} (${cfg.interval})${send ? "" : "  DRY RUN, nothing sent"}`);
  return { lines, alerts, state: send ? next : state };
}

export async function trade(cfg: TradeConfig, ex: Exchange, send: boolean): Promise<void> {
  const file = join(DATA_DIR, `trade-${ex.env}-${cfg.strategy}.json`);
  const state = (await readJson<TradeState>(file)) ?? {};
  const out = await tradeTick(cfg, state, { ex, send, candles: (s, iv, a, b, base) => klines(s, iv, a, b, fetch, base) });
  // Orders are already on the exchange: record that first, then report.
  if (send) await writeJson(file, out.state);
  console.log(out.lines.join("\n"));
  for (const a of out.alerts) console.log(`  * ${a}`);
  if (send && out.alerts.length) {
    await notify([`Bybit ${ex.env} ${cfg.strategy} (fake money)`, ...out.alerts].join("\n")).catch((e: unknown) =>
      console.error(`Telegram alert failed: ${e instanceof Error ? e.message : String(e)}`));
  }
}

/**
 * One-off check of the real order path on the fake-money account: open the smallest allowed
 * long with a stop-loss, confirm Bybit shows it with the stop attached, close it, confirm flat.
 * Refuses to start if the coin already has a position, so it can never disturb a bot trade.
 */
export async function orderTest(ex: Exchange, symbol: string, price: number, opts: { now?: number; waitMs?: number } = {}): Promise<string[]> {
  const now = opts.now ?? Date.now();
  const wait = (): Promise<void> => new Promise((r) => setTimeout(r, opts.waitMs ?? 1500));
  const lines: string[] = [`Order test on Bybit ${ex.env} (fake money), ${symbol} at about ${price}`];
  const before = await ex.position(symbol);
  if (before.side !== 0) throw new Error(`${symbol} already has a ${dir(before.side)} position of ${before.qty} on Bybit ${ex.env}; not touching it`);

  const inst = await ex.instrument(symbol);
  // Smallest size Bybit accepts: its minimum quantity, and at least about $6 of value.
  const stepsFor6 = Math.ceil(6 / price / Number(inst.qtyStep) - 1e-9);
  const qty = floorTo(Math.max(inst.minQty, stepsFor6 * Number(inst.qtyStep)), inst.qtyStep);
  const stop = roundTo(price * 0.9, inst.tick);
  const equity = await ex.equity();
  if (equity < Number(qty) * price) {
    throw new Error(`the Bybit ${ex.env} account holds ${usd(equity)}, less than the ${usd(Number(qty) * price)} this test needs; add test funds to the Unified Trading account`);
  }
  await ex.setLeverage(symbol, 1);
  lines.push(`  1. open LONG ${qty} (${usd(Number(qty) * price)}) with stop ${stop}: ${await ex.order({ symbol, side: 1, qty, reduceOnly: false, stop, linkId: `fb-test-${now}-o` })}`);

  let pos = before;
  for (let i = 0; i < 5 && pos.side === 0; i++) {
    await wait();
    pos = await ex.position(symbol);
  }
  if (pos.side !== 1) throw new Error(`the order was accepted but no ${symbol} position appeared; check the account on Bybit ${ex.env}`);
  lines.push(`  2. Bybit shows LONG ${pos.qty} from ${pos.entryPx}, stop ${pos.stop ?? "MISSING"}`);

  lines.push(`  3. close: ${await ex.order({ symbol, side: -1, qty: floorTo(pos.qty, inst.qtyStep), reduceOnly: true, linkId: `fb-test-${now}-c` })}`);
  for (let i = 0; i < 5 && pos.side !== 0; i++) {
    await wait();
    pos = await ex.position(symbol);
  }
  if (pos.side !== 0) throw new Error(`the ${symbol} test position did not close; close it by hand on Bybit ${ex.env}`);
  lines.push("  4. Bybit shows flat again");
  lines.push(lines[2]!.includes("MISSING") ? "FAILED: the position opened without a stop-loss" : "PASSED: open, stop-loss and close all work");
  return lines;
}
