import { DEFAULTS, combine, run, stats, type Result, type Stats } from "./backtest.js";
import { intervalMs, klines } from "./bybit.js";
import { history } from "./data.js";
import { notify } from "./notify.js";
import { paper } from "./paper.js";
import { strategies } from "./strategies.js";
import { bybitExchange } from "./exchange.js";
import { orderTest, trade } from "./trade.js";

function flags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    out[a.slice(2)] = next !== undefined && !next.startsWith("--") ? argv[++i]! : "true";
  }
  return out;
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

function row(label: string, s: Stats, tail: Stats, fees: number, funding: number): string {
  const pf = Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : "inf";
  return [
    label.padEnd(12), pct(s.ret).padStart(9), pct(s.cagr).padStart(8), pct(s.maxDD).padStart(8), s.sharpe.toFixed(2).padStart(7),
    String(s.trades).padStart(7), pct(s.winRate).padStart(7), pf.padStart(6), fees.toFixed(0).padStart(7), funding.toFixed(0).padStart(8),
    pct(tail.ret).padStart(10), tail.sharpe.toFixed(2).padStart(8),
  ].join(" ");
}

async function backtest(f: Record<string, string>): Promise<void> {
  const symbols = (f.symbols ?? "BTCUSDT,ETHUSDT,SOLUSDT").split(",");
  const interval = f.interval ?? "240";
  const days = Number(f.days ?? 1095);
  const step = intervalMs(interval);
  const opts = {
    ...DEFAULTS, intervalMs: step,
    equity0: Number(f.equity ?? DEFAULTS.equity0) / symbols.length,
    risk: Number(f.risk ?? DEFAULTS.risk), maxLev: Number(f.lev ?? DEFAULTS.maxLev),
    fee: Number(f.fee ?? DEFAULTS.fee), slip: Number(f.slip ?? DEFAULTS.slip),
  };

  const hist = [];
  for (const s of symbols) hist.push(await history(s, interval, days, f.refresh === "true"));
  // Start every symbol at the same bar so the accounts can be added together.
  const start = Math.max(...hist.map((h) => h.bars[0]!.t));
  const end = Math.min(...hist.map((h) => h.bars[h.bars.length - 1]!.t));
  for (const h of hist) h.bars = h.bars.filter((b) => b.t >= start && b.t <= end);
  const n = hist[0]!.bars.length;
  const tailFrom = Math.floor(n * 0.7);
  const day = (t: number): string => new Date(t).toISOString().slice(0, 10);

  console.log(`Bybit USDT perpetuals, ${interval === "D" ? "1d" : `${Number(interval) / 60}h`} candles, ${day(start)} to ${day(end)} (${n} bars)`);
  console.log(`Account $${(opts.equity0 * symbols.length).toFixed(0)} split evenly across ${symbols.join(", ")}; risk ${pct(opts.risk)} per trade, max ${opts.maxLev}x, fee ${(opts.fee * 100).toFixed(3)}% + slippage ${(opts.slip * 100).toFixed(2)}% per fill, funding included`);
  console.log(`"last 30%" covers ${day(hist[0]!.bars[tailFrom]!.t)} onward.\n`);
  const head = ["".padEnd(12), "return".padStart(9), "per yr".padStart(8), "max DD".padStart(8), "sharpe".padStart(7), "trades".padStart(7),
    "win".padStart(7), "PF".padStart(6), "fees $".padStart(7), "fund. $".padStart(8), "last 30%".padStart(10), "sharpe".padStart(8)].join(" ");

  for (const strat of strategies(86_400_000 / step)) {
    console.log(`${strat.name}: ${strat.about}`);
    console.log(head);
    const results: Result[] = [];
    for (const h of hist) {
      const r = run(h.bars, h.funding, strat, opts);
      results.push(r);
      console.log(row(h.symbol, stats(r, opts.equity0, step), stats(r, opts.equity0, step, tailFrom), r.fees, r.funding));
    }
    const all = combine(results);
    const total = opts.equity0 * symbols.length;
    console.log(row("ALL", stats(all, total, step), stats(all, total, step, tailFrom), all.fees, all.funding));
    console.log("");
  }
}

/** An optional positive number from a flag or setting; a typo must not silently mean "no cap". */
function positive(v: string | undefined, name: string): number | undefined {
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  if (!(n > 0)) throw new Error(`${name} must be a positive number (got "${v}")`);
  return n;
}

/** --start as milliseconds since epoch or an ISO date. */
function startTime(v: string): number {
  const t = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(t) || t > Date.now()) throw new Error(`--start "${v}" is not a past time (use ms since epoch or an ISO date)`);
  return t;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const f = flags(rest);
  if (cmd === "backtest") return backtest(f);
  if (cmd === "alert-test") {
    const sent = await notify("futures-bot: Telegram alerts are working.");
    console.log(sent ? "Sent a test message to Telegram." : "Not sent: SHOP_TG_TOKEN and TG_OWNER_ID are not set (copy .env.example to .env and fill it in).");
    if (!sent) process.exitCode = 1;
    return;
  }
  if (cmd === "order-test") {
    const ex = bybitExchange();
    const symbol = f.symbol ?? "SOLUSDT";
    const bars = await klines(symbol, "1", Date.now() - 600_000, Date.now(), fetch, ex.marketBase);
    const last = bars[bars.length - 1];
    if (!last) throw new Error(`no recent price for ${symbol} on Bybit ${ex.env}`);
    const lines = await orderTest(ex, symbol, last.c);
    console.log(lines.join("\n"));
    if (!lines[lines.length - 1]!.startsWith("PASSED")) process.exitCode = 1;
    return;
  }
  if (cmd === "trade") {
    return trade({
      strategy: f.strategy ?? "donchian",
      symbols: (f.symbols ?? "BTCUSDT,ETHUSDT,SOLUSDT").split(","),
      interval: f.interval ?? "240",
      risk: Number(f.risk ?? DEFAULTS.risk),
      maxLev: Number(f.lev ?? DEFAULTS.maxLev),
      equityCap: positive(f.equity ?? process.env.TRADE_EQUITY, "equity"),
    }, bybitExchange(), f.send === "true");
  }
  if (cmd === "paper") {
    if (!f.strategy) throw new Error("pick one: --strategy donchian | ema-trend | momentum | mean-revert");
    return paper({
      strategy: f.strategy,
      symbols: (f.symbols ?? "BTCUSDT,ETHUSDT,SOLUSDT").split(","),
      interval: f.interval ?? "240",
      equity0: Number(f.equity ?? DEFAULTS.equity0),
      risk: Number(f.risk ?? DEFAULTS.risk),
      maxLev: Number(f.lev ?? DEFAULTS.maxLev),
      startedAt: f.start ? startTime(f.start) : undefined,
    }, { reset: f.reset === "true", watch: f.watch === "true" });
  }
  console.log("usage: npm run backtest -- [--symbols A,B] [--interval 240] [--days 1095] [--risk 0.01] [--lev 3] [--refresh]\n       npm run paper -- --strategy NAME [--watch] [--reset] [--start TIME]\n       npm run trade -- [--strategy NAME] [--equity 10000] [--send]   (Bybit testnet/demo only; without --send it is a dry run)");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
