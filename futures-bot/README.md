# futures-bot

Trading bot for Bybit USDT perpetuals. Today it can backtest strategies on real Bybit history and paper trade one of them on live candles. It does not place orders and needs no API key.

## Use

```
npm install
npm run backtest                       # 3 years of 4h candles, BTC/ETH/SOL
npm run backtest -- --interval 60      # 1h candles
npm run backtest -- --symbols BTCUSDT,XRPUSDT --days 730 --risk 0.02
npm run paper -- --strategy donchian --watch
npm test
```

`paper` starts a $1,000 pretend account the first time it runs and remembers the start time in `data/`. Each run replays the strategy from that moment on live candles and prints equity, open positions and what it would do at the next candle. `--watch` keeps it running and wakes after each candle closes; `--reset` starts a new account.

## Alerts

With `SHOP_TG_TOKEN` and `TG_OWNER_ID` set (the same Telegram bot the shop uses), `paper` messages the owner whenever a pretend position opens or closes. The first run after a start or a lost state only records what exists, so old trades are never re-sent.

To get them, copy `.env.example` to `.env`, fill in the two values, and check with `npm run alert-test`.

Bybit refuses requests from GitHub's servers (HTTP 403 on both of its API hosts), so the check runs on a Windows PC instead of in Actions:

```
powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1
```

That registers a scheduled task, "futures-bot paper", which runs a check every hour with no window and appends the output to `data/paper-task.log`. A check that finds no newly closed candle changes nothing, and missed checks are caught up when the PC is next on. `-Remove` deletes the task.

## Trading on Bybit's fake-money accounts

`npm run trade` places the strategy's orders on Bybit **testnet** (its own exchange with free test funds) or **demo trading** (real prices, pretend funds). Those are the only two hosts the code knows; it cannot reach the real exchange.

1. Create an API key on testnet.bybit.com with permission for contract orders and positions, and no withdrawal permission.
2. Put it in `.env` as `BYBIT_TEST_KEY` and `BYBIT_TEST_SECRET` (see `.env.example`). Set `BYBIT_TRADE_ENV=demo` for demo trading.
3. `npm run trade` is a dry run: it reads the account and prints what it would do. `npm run trade:send` places orders.

`npm run order-test` checks the real order path once: it opens the smallest allowed SOL long (about $6) with a stop-loss, confirms Bybit shows it, closes it, and confirms the account is flat. It refuses to run if SOL already has a position.

Once `.env` holds a test key, the hourly scheduled task also runs `trade --send` and appends its output to `data/trade-task.log`. Remove the key from `.env` to stop it.

What `trade` does on each run, per coin:

- Acts once per closed 4-hour candle. After a gap it walks the missed candles in order, so a breakout that happened while the PC was off is still taken, late, with a fresh stop. Its very first run only looks at the latest candle.
- Entries are market orders with the stop-loss attached to the position on Bybit, so the stop works while the bot is not running. Size is rounded down to Bybit's step; an order below Bybit's minimum is skipped, never rounded up.
- If the position is gone and the bot did not close it, that is a stop-out: it alerts and blocks that direction until the signal resets.
- If Bybit shows a position the bot did not open, it stops trading that coin and says so.
- `TRADE_EQUITY=10000` in `.env` sizes positions as if the account held at most that much (test accounts are often very large).

## How the backtest works

- A signal is computed when a candle closes and filled at the next candle's open.
- Every fill pays the Bybit taker fee (0.055%) plus 0.02% slippage; funding is paid or received from Bybit's real funding history.
- Position size comes from the stop: a stop-out loses `--risk` of the account (1% by default), capped at `--lev` times equity (3x).
- Stops fill at the stop price, or at the open if price gapped past it.
- After a stop-out, the same direction is blocked until the strategy stops asking for it.
- The account is split evenly across the symbols; the `ALL` row is the whole account.
- "last 30%" is the most recent 30% of the period, shown separately so a strategy that only worked long ago stands out.

Strategy lookbacks are textbook defaults set in days (`src/strategies.ts`); none were tuned on this data. A backtest is still not a forecast.

## Layout

- `src/bybit.ts`: public market data (candles, funding)
- `src/backtest.ts`: simulation engine and statistics
- `src/strategies.ts`: donchian, ema-trend, momentum, mean-revert, buy-hold
- `src/paper.ts`: paper trading on live candles
- `src/exchange.ts`: signed Bybit client, testnet and demo only
- `src/trade.ts`: order placement loop
- `src/cli.ts`: commands
