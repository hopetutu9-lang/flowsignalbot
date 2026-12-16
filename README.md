# Binance SMC Futures

Testnet-first multi-user operations console for Binance USDT-M Futures. It retains the existing React dashboard and Express API, uses encrypted per-user credentials and file-backed SQLite, supports manual orders and trade protection, and scans confirmation-based SMC setups.

> Trading futures is high risk. Signals and risk controls do not guarantee profit. Start on Testnet. Use an API key with futures access only; never grant withdrawal permission.

## Requirements

- Node.js 22 or newer and npm
- A Binance Futures Testnet account for initial API testing
- Three private environment values: `ADMIN_PASSWORD` (12+ characters), `JWT_SECRET` (32+ characters), and `ENCRYPTION_KEY` (exactly 64 hex characters)

## Local setup

```sh
cp .env.example .env
```

Set strong unique values in `.env`. Generate an encryption key with `openssl rand -hex 32` and a JWT secret with `openssl rand -base64 48`. Keep `.env` private; it is ignored by Git. Do not paste secrets into source files, issues, or chat.

```sh
npm install
npm run build
npm start
```

Open `http://localhost:5000`. The first administrator is created at startup using `ADMIN_EMAIL` and `ADMIN_PASSWORD`. The default email is `turikumwenayofabrice3@gmail.com`. New users can register with a full name, email, username, and password. Change the administrator password after login.

For frontend/backend hot reload, run `npm run dev`; the UI is served by Vite and proxies `/api` and `/ws` to port 5000. Start the API with `npm run dev:api` if you prefer separate terminals.

## Security and exchange setup

- The app defaults to Binance Futures Testnet. Live trading is disabled unless `ENABLE_LIVE_TRADING=true` and an admin confirms live mode in the control panel.
- Each user connects their own key/secret from Account. Credentials are validated against Binance before storage and encrypted with AES-256-GCM using `ENCRYPTION_KEY`.
- API keys are never returned to the browser. Disable withdrawals on the exchange key.
- Passwords use bcrypt. Session cookies are HttpOnly, SameSite, and Secure in production. Login and registration are rate limited; user-owned trading routes are scoped to separate database files.
- The administrator retains user management, bot controls, and audit-log access.
- Never change `ENCRYPTION_KEY` after credentials have been saved unless you have securely re-encrypted those credentials; losing the key makes them unrecoverable.

## Strategy and risk

### SMC strategy (`src/server/trading/smc.ts`)

One pure module drives both the live scanner and the backtester, so what is backtested is what trades. Only **closed** candles are used (no repainting, no look-ahead). Default timeframes: 4H direction, 1H confirmation, 15M setup; configurable in the control room.

1. **4H direction**: swing highs/lows (2-candle pivots with an ATR significance filter). HH+HL = bullish, LH+LL = bearish, anything else = unclear, and unclear means no trade.
2. **1H confirmation (mandatory)**: a clearly opposite 1H structure rejects the trade. A neutral 1H passes only if price is on the correct side of the 1H EMA21. No candle-colour fallbacks.
3. **Liquidity sweep**: the first breach of a confirmed swing level, reclaimed by a close back through the level within 3 candles. A level can be swept only once; a close beyond it without reclaim is a breakdown, not a sweep.
4. **BOS / CHoCH after the sweep**: first close beyond the latest pre-sweep swing (plus an ATR margin), within 20 candles of the sweep and not stale. CHoCH when the prior 15M trend was opposite, otherwise BOS.
5. **Order block**: last opposing candle before the displacement. Any close through the block invalidates it; a second visit means it is mitigated.
6. **Entry confirmation**: a directional candle that closes **after** the retest candle, inside the retest window, at or beyond the block midpoint. The entry is that candle's close; entries too far from the block (> 1 ATR) or too far from the live price (> 0.35 R) are rejected. Stop = block/sweep extreme minus a buffer; risk must be 0.1%-3% of price.
7. A setup (`symbol:direction:sweepCandle:breakCandle`) is stored and traded once, even after the trade closes.

Rejected setups record their reason. `structureFilter`, `orderBlockFilter` and `liquiditySweepFilter` settings are honoured by the scanner.

Manual MARKET and LIMIT orders validate exchange precision (tickSize/stepSize/min notional from exchangeInfo), quantity, margin, leverage and One-Way/Hedge position mode.

### Protection model (one Take Profit + one Stop Loss)

Every position (automatic or manual) gets exactly **one** Stop Loss (`STOP_MARKET`) and **one** Take Profit (`TAKE_PROFIT_MARKET`) through Binance's Algo Order API (`/fapi/v1/algoOrder`, `closePosition=true`, with a quantity/reduceOnly fallback). TP1/TP2/TP3 no longer exist in logic, database or UI. The Take Profit is `entry ± |entry − SL| × takeProfitRR` (admin setting, default 2) unless a manual TP is typed.

- `algoId` / `clientAlgoId` are stored separately from regular `orderId`s; ids are validated before any request, which removes the `-1102` lookups.
- A position is shown **PROTECTED** only when both orders are read back from Binance's open algo list with status `NEW`. Otherwise it shows PARTIAL / UNPROTECTED / UNKNOWN.
- Failure handling: retries (idempotent via `clientAlgoId`), notification, then emergency market close when no Stop Loss can be established. A failing TP alone keeps the SL and keeps retrying.
- Replacement (Break Even, trailing, manual edit): place the new order, read it back, update the DB, only then cancel the old one.
- **Break Even (the **TP1 milestone**)** moves the SL to the actual entry at `breakEvenTriggerR` (default 1R). The **TP2 milestone** (`tp2TriggerR`, default 1.5R) moves the SL to the TP1 price (`entry ± breakEvenTriggerR × risk`). TP1/TP2 are price milestones that move the single stop; they are **not** extra orders, so Binance always holds exactly one SL and one final TP. **Trailing** activates at `trailingActivationR` (default 1.5R) or a manual activation price, follows the best mark price by `trailingStopDistancePct`, never moves backwards, and every move is a confirmed SL replacement.
- A 5-second position manager and the user-data stream (`ORDER_TRADE_UPDATE`, `ACCOUNT_UPDATE`, `ALGO_UPDATE`) drive reconciliation; a full reconcile also runs at startup, so a Railway restart recovers cleanly.
- Home, Manual Trading and Open Positions use the same position snapshot service (`snapshots.ts`).
- **Entry safeguards**: one entry at a time per symbol, no entry while a position/pending entry is tracked, a signal can be used once, the live price is fetched first (skipped when it already crossed the SL or ran > 0.35 R past the plan), size is computed from the live price, and after the fill the **real risk is recomputed from the actual fill price**. A fill through the SL is closed immediately; a fill that makes the risk > 1.25x the planned risk is cut back; partial fills are tracked at the real quantity. The opened notification shows the real risk.
- **Close reasons** (never guessed): TAKE_PROFIT, STOP_LOSS, BREAK_EVEN_STOP, PROFIT_LOCK_STOP (SL after TP2), TRAILING_STOP, MANUAL_CLOSE, EMERGENCY_CLOSE, LIQUIDATION and ADL (confirmed through Binance `forceOrders`), otherwise EXCHANGE_CLOSED (cause not confirmed). P&L is the settled figure from Binance fills minus commissions and funding; when Binance cannot confirm it, the row is flagged unconfirmed.

### Notifications

In-app notifications (bell menu, `GET /api/notifications`) for: position opened, TP/SL placed, TP/SL filled, Break Even, trailing activated/updated, position closed, protection failed/unverified, emergency close. They are written only after Binance confirms the event and are de-duplicated. Telegram/e-mail delivery is not included.

### Performance analytics

`GET /api/performance` (also `performance` in `/api/dashboard`) counts only **closed** trades with Binance-confirmed net P&L: win rate, wins/losses, net P&L after fees, profit factor (`null` when there are no losses), max drawdown on the realized equity curve, average win/loss, expectancy, per-pair and separate LONG/SHORT statistics. Open positions are only counted separately; closed trades with unconfirmed P&L are shown as a count and excluded.

### Backtesting

```sh
npm run backtest -- --symbols BTCUSDT,ETHUSDT,SOLUSDT --days 730 --out report.json
```

Downloads public 15m Binance Futures klines (no API key), caches them in `backtest-cache/`, derives 1H/4H, and runs the same `analyzeSmc` as the scanner: entry at the **next candle open** with adverse slippage and taker fees, stop-first when SL and TP share a candle, BE/TP2 moves only after the candle that reached them, one position per symbol, risk-based sizing. It prints total, in-sample (first 70%) vs out-of-sample, per-regime (trending/ranging/volatile), LONG/SHORT, win rate, profit factor, net P&L, max drawdown, and states when fewer than 200 trades were produced. No parameter is tuned on the data. **No real-market results are shipped with this project**; run it yourself and treat the output as measured history, not a forecast or guarantee. Use `--offline` to run from the cache.

### Testing

`npm test` runs smoke, strategy (20 checks on synthetic candles), exchange, analytics (hand-computed values), backtest-engine (mechanics and no-look-ahead on synthetic data) and protection (38 tests) scripts. `scripts/protection-test.mjs` runs against `scripts/mock-binance.mjs`, a **local mock written from the Binance docs, not the real testnet**. For a real check run `scripts/testnet-e2e.mjs` with your own Binance Futures **testnet** keys (see the header of that file).

The scanner discovers USDT-quoted perpetual contracts in `TRADING` status through `exchangeInfo`, caches the list briefly, isolates symbol failures, and advances through the full universe in bounded automatic batches. Manual scans can request the full eligible universe; Binance rate limits pause scans rather than claiming completion.

## Database and persistent storage

SQLite remains the database and is created automatically at `DATA_DIR/trading.db` (default `./data/trading.db`). Existing administrator data is preserved there; each other account gets `DATA_DIR/users/<user-id>/trading.db`. Schema changes are migrated on startup. Back up the whole data directory and matching encryption key together. Do not commit database files.

## Docker

```sh
docker build -t binance-smc-futures .
docker run --rm -p 5000:5000 \
  -e ADMIN_EMAIL=turikumwenayofabrice3@gmail.com \
  -e ADMIN_PASSWORD='choose-a-long-unique-password' \
  -e JWT_SECRET='set-at-least-32-random-characters-here' \
  -e ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -e DEFAULT_ENVIRONMENT=testnet \
  -e ENABLE_LIVE_TRADING=false \
  -v bot-data:/app/data \
  binance-smc-futures
```

For production, inject secrets via the hosting platform's secret manager instead of shell history.

## Railway deployment

1. Create a private GitHub repository. Upload the extracted project files directly to its root (not inside another nested project folder). Keep `.env`, `node_modules`, and `data/*.db` out of Git.
2. In Railway, create a project from that GitHub repository. The included `railway.toml` selects the Dockerfile and health endpoint. Railway provides `PORT`; the app listens on it.
3. Add a persistent volume mounted at `/app/data`, then set `DATA_DIR=/app/data`. This directory must persist for the admin database and each user's database.
4. Add `ADMIN_PASSWORD`, `JWT_SECRET`, and `ENCRYPTION_KEY` through Railway Variables. Ensure the encryption key is 64 hexadecimal characters. Set `NODE_ENV=production`, `DEFAULT_ENVIRONMENT=testnet`, and `ENABLE_LIVE_TRADING=false`.
5. Add a Railway public domain and wait for the `/api/healthz` health check to pass. Sign in, change the admin password, connect Testnet credentials, and validate before enabling automation.
6. Only consider live trading after independent testing and explicit confirmation in the app. Set `ENABLE_LIVE_TRADING=true` in the platform variables to permit the explicit admin control; production still defaults to Testnet until configured.

## Tests

```sh
npm test
```

Tests start an isolated server with throwaway secrets and a temporary SQLite directory, exercise admin bootstrap, registration, username login, profile edits, role checks, per-user settings/database isolation, AES-GCM round trips, and default Testnet policy. Synthetic candle tests cover bullish and bearish SMC setups, non-blocking 1H context, configurable timeframes, closed candles, explicit rejection reasons, and absence of scores. Mocked Binance market-data tests verify `exchangeInfo` eligibility, ticker filtering, HTTP 429 retry, and HTTP 418 backoff. These automated tests do not connect to Binance Testnet or submit authenticated orders; validate execution with a dedicated Testnet account before enabling real trading.

## Main routes

- `GET /api/healthz` — health check
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` — accounts and sessions
- `GET/PUT /api/profile`, `POST /api/manual/orders` — personal profile and manual trading
- `POST /api/binance/validate`, `POST /api/binance/connect`, `DELETE /api/binance/credentials` — personal Binance connection
- `GET /api/performance` — closed-trade statistics
- `GET /api/dashboard`, `/api/markets`, `/api/signals`, `/api/trades`, `/api/positions` — authenticated app data
- `POST /api/positions/:symbol/partial-close`, `POST /api/positions/:symbol/break-even`, `PUT /api/positions/:symbol/management`, `PUT /api/positions/:symbol/protection`, `POST /api/positions/:symbol/close` — exchange-backed position management
- `/ws` — authenticated market updates

The source of truth is the API route implementation; all private endpoints require authentication and admin-only controls enforce role checks.
