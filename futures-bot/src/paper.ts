import { join } from "node:path";
import { DEFAULTS, combine, run, type Result } from "./backtest.js";
import { intervalMs } from "./bybit.js";
import { DATA_DIR, live, readJson, writeJson, type History } from "./data.js";
import { notify, telegramConfigured } from "./notify.js";
import { strategies } from "./strategies.js";

// Paper trading: the same simulation as the backtest, started at a fixed
// moment and re-run on live candles. No orders are sent and no key is needed.

export interface PaperState {
  strategy: string;
  symbols: string[];
  interval: string;
  startedAt: number;
  equity0: number;
  risk: number;
  maxLev: number;
  /** Closed trades already printed, per symbol. */
  reported: Record<string, number>;
  /** Entry time of the open position already alerted, per symbol. */
  openSeen?: Record<string, number>;
  /** False until the first tick: that tick records what exists without alerting. */
  seeded?: boolean;
}

export type Load = (symbol: string, interval: string, startMs: number) => Promise<History>;

export const stateFile = (strategy: string): string => join(DATA_DIR, `paper-${strategy}.json`);

const usd = (x: number): string => `${x < 0 ? "-" : ""}$${Math.abs(x).toFixed(2)}`;
const when = (t: number): string => new Date(t).toISOString().slice(0, 16).replace("T", " ");
const dir = (s: number): string => (s > 0 ? "LONG" : s < 0 ? "SHORT" : "FLAT");

/**
 * One update. `lines` is the full status to print; `alerts` are the events that
 * are new since the last tick (position opened or closed), worth a message.
 */
export async function tick(state: PaperState, load: Load = live): Promise<{ lines: string[]; alerts: string[]; state: PaperState }> {
  const step = intervalMs(state.interval);
  const strat = strategies(86_400_000 / step).find((s) => s.name === state.strategy);
  if (!strat) throw new Error(`unknown strategy "${state.strategy}"`);
  const sleeve = state.equity0 / state.symbols.length;
  const lines: string[] = [];
  const results: Result[] = [];
  const reported = { ...state.reported };
  const openSeen = { ...state.openSeen };
  const events: string[] = [];

  for (const symbol of state.symbols) {
    const h = await load(symbol, state.interval, state.startedAt - (strat.warmup + 5) * step);
    const r = run(h.bars, h.funding, strat, {
      ...DEFAULTS, intervalMs: step, equity0: sleeve, risk: state.risk, maxLev: state.maxLev, tradeFrom: state.startedAt,
    });
    results.push(r);
    for (const t of r.trades.slice(reported[symbol] ?? 0)) {
      lines.push(`  closed ${symbol} ${dir(t.side)} ${when(t.entryT)} @ ${t.entryPx.toFixed(2)} -> ${when(t.exitT)} @ ${t.exitPx.toFixed(2)} (${t.reason}): ${usd(t.pnl)}`);
      events.push(`Closed ${dir(t.side)} ${symbol} at ${t.exitPx.toFixed(2)} (${t.reason === "stop" ? "stop hit" : "exit signal"}): ${usd(t.pnl)}`);
    }
    reported[symbol] = r.trades.length;
    const last = h.bars[h.bars.length - 1]!;
    const pos = r.open;
    if (pos && openSeen[symbol] !== pos.entryT) {
      const worth = pos.qty * pos.entryPx;
      events.push(`Opened ${dir(pos.side)} ${symbol} at ${pos.entryPx.toFixed(2)}, size ${usd(worth)}${pos.stop !== undefined ? `, stop ${pos.stop.toFixed(2)} (risk ${usd(pos.qty * Math.abs(pos.entryPx - pos.stop))})` : ""}`);
    }
    if (pos) openSeen[symbol] = pos.entryT;
    else delete openSeen[symbol];
    let line = `  ${symbol} ${last.c.toFixed(2)}: `;
    line += pos
      ? `${dir(pos.side)} ${pos.qty.toFixed(4)} from ${pos.entryPx.toFixed(2)}${pos.stop !== undefined ? `, stop ${pos.stop.toFixed(2)}` : ""}, open P&L ${usd(pos.side * pos.qty * (last.c - pos.entryPx) - pos.costs)}`
      : "flat";
    if (r.pending) line += `; next bar: ${r.pending.target === 0 ? "close" : `go ${dir(r.pending.target)}`}`;
    lines.push(line);
  }

  const all = combine(results);
  const equity = all.equity[all.equity.length - 1] ?? state.equity0;
  lines.unshift(`${when(Date.now())} UTC  paper ${state.strategy} (${state.interval}): equity ${usd(equity)} (${((equity / state.equity0 - 1) * 100).toFixed(2)}% since ${when(state.startedAt)}), ${all.trades.length} closed trades`);
  const alerts = state.seeded && events.length
    ? [`Paper ${state.strategy} (pretend money)`, ...events, `Account ${usd(equity)} (${((equity / state.equity0 - 1) * 100).toFixed(2)}%)`]
    : [];
  return { lines, alerts, state: { ...state, reported, openSeen, seeded: true } };
}

/** Load the saved paper account, or start a new one now. */
export type PaperInit = Omit<PaperState, "startedAt" | "reported" | "openSeen" | "seeded"> & {
  /** Pin the account's start time, so it survives losing the saved state. */
  startedAt?: number;
};

export async function loadOrStart(init: PaperInit, reset: boolean): Promise<PaperState> {
  const saved = reset ? null : await readJson<PaperState>(stateFile(init.strategy));
  if (saved && (init.startedAt === undefined || saved.startedAt === init.startedAt)) return saved;
  const state: PaperState = { ...init, startedAt: init.startedAt ?? Date.now(), reported: {}, openSeen: {}, seeded: false };
  await writeJson(stateFile(init.strategy), state);
  return state;
}

export async function paper(init: PaperInit, opts: { reset: boolean; watch: boolean }): Promise<void> {
  let state = await loadOrStart(init, opts.reset);
  if (!telegramConfigured()) console.log("(Telegram alerts off: SHOP_TG_TOKEN and TG_OWNER_ID are not set here)");
  const step = intervalMs(state.interval);
  for (;;) {
    try {
      const out = await tick(state);
      console.log(out.lines.join("\n"));
      // Send before saving: if Telegram is down the events stay unreported and go out next time.
      if (out.alerts.length && (await notify(out.alerts.join("\n")))) console.log(`  sent ${out.alerts.length - 2} alert(s) to Telegram`);
      state = out.state;
      await writeJson(stateFile(state.strategy), state);
    } catch (e) {
      console.error(`tick failed: ${e instanceof Error ? e.message : String(e)}`);
      if (!opts.watch) process.exitCode = 1;
    }
    if (!opts.watch) return;
    // Wake shortly after the next candle closes.
    const wait = step - (Date.now() % step) + 20_000;
    await new Promise((r) => setTimeout(r, wait));
  }
}
