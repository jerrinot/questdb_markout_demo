# Beat the Market Makers — game spec

You are implementing an arcade game frontend for this repo. This document is
self-contained: everything you need — domain, data model, API contracts, the
unreleased client's API, art direction, and acceptance criteria — is here.
Read it fully before writing code.

## Mission

Turn markout analysis into a game a conference visitor plays for 90 seconds
and screenshots. The player trades a **live crypto market** against four
resident bots. Thirty seconds after each trade, the market itself grades them
with the metric real trading desks use (markout). It must **look and feel
like a game**: chunky pixel art, animation, juice, sound — and it must be
**funny**: cheeky, dry, a little mean about your losses (see Tone & copy).
It must NOT look like a website, a dashboard, or a bootstrapped admin
template.

## What exists already (do not rebuild)

```
ingest.py      writes live Coinbase data + 4 bot traders into QuestDB
dashboard.py   Streamlit analytics ("the research desk") on :8501
compose.yml    questdb (:9000) + ingest + dashboard
vendor/        the unreleased QuestDB Python client 5.0 (built from source)
```

`docker compose up --build` runs everything. QuestDB's web console is on
:9000 (run SQL there to inspect data; HTTP API: `GET /exec?query=...`).

Your deliverable is a new `game/` directory + one new compose service:

```
game/
  main.py            FastAPI app: static files, REST, WebSocket
  static/
    index.html
    game.js          Phaser 3 scene(s)
    phaser.min.js    vendored (no CDN dependency at runtime)
    assets/          spritesheets, font, sounds
  make_sprites.py    generates the PNG spritesheets (Pillow) — sprites must
                     be reproducible from code, not one-off binaries
```

## Domain primer (all you need)

- The tape: `trades` — every public trade on Coinbase (BTC-USD, ETH-USD,
  SOL-USD). The quotes: `market_data` — best bid/ask over time. The mid-price
  is `(bid + ask) / 2`.
- A **taker** buys at the ask / sells at the bid — paying the half-spread. A
  **maker** posts quotes and earns it. Our `maker` bot is "the house".
- **Markout**: how the mid moved after your trade, sign-adjusted so positive
  = the market moved in your favor. Buy at the ask, and at t+30s the mid is
  above what you paid → positive markout → you were "informed". Mid moved
  against you → you got "picked off" (adverse selection). Units: basis
  points (1 bp = 0.01%).
- Every taker starts ~half a spread underwater at t=0. That's the house
  edge. Random clicking loses on average. This asymmetry IS the game.

## Game design

### Loop (one round ≈ 35 s)
1. Attract screen → player enters a handle (2–12 chars, `[a-zA-Z0-9_]`),
   picks a symbol (default BTC-USD).
2. Arena shows the live market. Player smashes **BUY** or **SELL**:
   a $10,000-notional market order, filled at the current touch
   (buy → ask, sell → bid).
3. A pending-trade meter counts down 30 s, showing the **running markout**
   live as quotes stream in — a bet resolving in real time. Up to 3 trades
   pending; one click per 5 s per player.
4. Settlement: the trade grades itself and plays the payoff animation:
   - markout ≥ +2 bps → **INFORMED** (coin burst, fanfare)
   - between −2 and +2 → **SPREAD PAID** (shrug)
   - ≤ −2 bps → **REKT** (screen shake, red flash, sad blip)
5. Session score updates; leaderboard visible at all times.

### Scoring
- Per trade: markout@30s in bps (formula below), plus dollar PnL
  (`markout_bps / 10000 * $10k`).
- Session: cumulative $ PnL and average markout bps.
- Leaderboard: all-time, ranked by average markout@30s, **minimum 5
  trades** to appear. Bots shown alongside players for reference ("the
  house" = maker).

### The bots (opponents, already running)
`momentum` (buys rises), `contrarian` (fades rises), `random` (coin flip),
`maker` (passive, earns the spread). They write to the same `fills` table
the player will. Give them on-screen personas (see Art).

## Data model (QuestDB tables — created by ingest.py, do not re-create)

```sql
trades      (timestamp TIMESTAMP, symbol SYMBOL, side SYMBOL, price DOUBLE, amount DOUBLE)
market_data (timestamp TIMESTAMP, symbol SYMBOL, best_bid DOUBLE, best_ask DOUBLE)
fills       (timestamp TIMESTAMP, symbol SYMBOL, strategy SYMBOL, side SYMBOL,
             passive BOOLEAN, price DOUBLE, amount DOUBLE)
```

**Player trades are just fills** with `strategy = '@' + handle` (the `@`
prefix namespaces players away from bot names). Write `passive = False`,
`side = 'buy' | 'sell'`, `price` = the touch you crossed, `amount` =
`10000 / price`. Doing it this way means the existing Streamlit analytics
(markout explorer, leaderboard, drill-down) automatically cover players —
link to it from the game as "visit the research desk".

## SQL you will need (copy these, they are correct)

Current touch (one row per symbol):

```sql
SELECT timestamp, symbol, best_bid, best_ask
FROM market_data LATEST ON timestamp PARTITION BY symbol;
```

Markout per strategy at 10s and 30s (NOTE: `h.offset` is in MICROSECONDS
on this server — divide by 1_000_000, not 1e9):

```sql
SELECT t.strategy, h.offset / 1000000 AS horizon_sec, count() AS n,
       avg(CASE t.side
             WHEN 'buy'  THEN ((m.best_bid + m.best_ask) / 2 - t.price) / t.price * 10000
             WHEN 'sell' THEN (t.price - (m.best_bid + m.best_ask) / 2) / t.price * 10000
           END) AS avg_markout_bps
FROM fills t
HORIZON JOIN market_data m ON (symbol) LIST (10s, 30s) AS h
WHERE t.timestamp > $1 AND t.timestamp < dateadd('s', -30, now())
GROUP BY t.strategy, horizon_sec;
```

Add `AND t.strategy LIKE '@%'` for players only. The
`timestamp < now()-30s` guard matters: younger fills would match stale
quotes and report garbage. Per-fill settlement: same query without
`GROUP BY`, selecting `t.timestamp, t.strategy, t.side, t.price` and the
mid, filtered to `t.timestamp > dateadd('m', -5, now())`.

## The QuestDB client (UNRELEASED 5.0 — your training data does not have it)

Import and connect (config in the string, or kwargs; both compose):

```python
import questdb
db = questdb.connect("ws::addr=questdb:9000;")   # QWP over WebSocket. NOT http:: or tcp::
```

- One `db` handle per process, thread-safe, created once at startup.
  Read `QDB_CONF` env var for the address (default above works in compose).
- Query: `with db.query(sql, [bind1, bind2]) as result: df = result.to_pandas()`
  Binds are positional `$1..$N`. A `QueryResult` must be created and consumed
  on the same thread — in async FastAPI, run each query inside one
  `anyio.to_thread.run_sync` call, never split across threads.
- Write a fill:

```python
from questdb import TimestampNanos
with db.sender() as sender:
    sender.row("fills",
               symbols={"symbol": sym, "strategy": "@" + handle, "side": side},
               columns={"passive": False, "price": price, "amount": amount},
               at=TimestampNanos.now())
    sender.flush(wait=True)   # blocks until the server accepted it
```

- Errors raise `questdb.QuestDBError` (has `.code`). Catch and return a
  clean HTTP error; never expose raw messages to the page.
- Do NOT add `pyarrow>=25` — it is pinned `<25` in pyproject.toml due to a
  crash bug (apache/arrow#50471). Leave the pin alone.

## Backend spec (FastAPI, add `fastapi` + `uvicorn[standard]` to pyproject)

- `GET /` → serves `static/index.html` (and static assets).
- `POST /api/trade` body `{handle, symbol, side}` →
  validate handle regex + symbol ∈ {BTC-USD, ETH-USD, SOL-USD} + side ∈
  {buy, sell}; enforce per-handle rate limit (1 per 5 s, in-memory dict) and
  max 3 unsettled; reject if the latest quote for the symbol is older than
  5 s (`409`, the UI greys the buttons). Fill at the touch, write the row,
  return `{fill_ts, price, amount}`.
- `WS /api/stream?symbol=BTC-USD` → server pushes JSON every ~250 ms:
  - `{"type":"quote","symbol":...,"bid":...,"ask":...,"mid":...,"ts":...}`
  - `{"type":"tape","price":...,"side":...,"amount":...}` (recent tape
    trades, for ambience — batch them)
  - every ~2 s: `{"type":"leaderboard","rows":[{"name","trades","avg_bps","pnl_usd"},...]}`
    (players via the markout SQL + bots, ranked)
  - every ~2 s, per connected player: `{"type":"settlement","fill_ts":...,
    "markout_bps":...,"pnl_usd":...,"grade":"informed|spread|rekt"}` for
    fills that just crossed the 30 s maturity.
- Running markout for pending trades is computed **client-side** in JS from
  the live mid vs the fill price — no server round-trip.
- Single worker process is fine. Poll QuestDB on a background task; fan out
  to sockets. Keep the whole backend ≲ 250 lines.

## Frontend spec (Phaser 3, vendored `phaser.min.js`, plain JS, no bundler)

Scenes: `Attract` (title + handle entry), `Arena` (the game), overlaying
DOM only for the text input. Canvas 960×540 logical, integer-scaled,
`pixelArt: true` so nearest-neighbor scaling keeps sprites crisp.

### Art direction — this is where you earn "kick-ass"

**16-bit arcade trading floor.** Think SNES-era: dark night-city backdrop
through big windows, neon signage, CRT glow. NOT flat-design, NOT gradient
hero sections, NOT emoji-as-graphics, NOT default fonts.

- **Palette**: commit to a limited palette (~16 colors): deep navy/ink
  background (#0d1021 family), neon magenta/cyan accents, warm gold for
  coins/money, hot red for REKT, phosphor green for the up-ticks. High
  saturation, high contrast — colorful, not pastel.
- **Sprites** (generate via `make_sprites.py` with Pillow, 32×32 or 48×48,
  drawn at 1× and scaled in-engine):
  - The four bots as characters at pixel desks with 2–4 frame idle
    animations: `maker` — smug casino-dealer with visor, stacking chips;
    `momentum` — dog in a tie chasing a rising candle; `contrarian` —
    grumpy bear sipping coffee; `random` — blindfolded octopus at a
    keyboard. Nameplates under each.
  - The player's avatar at a center desk.
  - Coins (spin animation), rocket, skull, candlestick fragments for
    particles.
  - Cheeky-moment props: player-as-fish (flop animation), plate with
    knife and fork, circling shark, cracked visor frame for the maker,
    speech-bubble 9-slice.
- **The market as a physical object**: a big jumbotron screen in the scene
  drawing the live mid-price as a scrolling line/candles (Phaser graphics,
  redrawn per tick), with the live bid/ask as two neon rails. The tape
  (`type:"tape"` events) scrolls across a ticker marquee at the top.
- **Juice, mandatory**: buttons depress with a tween and a click sound;
  firing a trade launches a projectile from your desk to the jumbotron;
  pending trades are progress bars that fill with rising tension (color
  shifts as running markout moves); INFORMED = coin-burst particles +
  score tween counting up; REKT = camera shake + red vignette + pixel
  "REKT" stamp slamming down; leaderboard rank changes slide, never jump.
  Idle bots animate forever so the scene is never static.
- **Type**: a pixel font (e.g. "Press Start 2P" — download the .ttf into
  assets, load with Phaser, do not hotlink). Tabular numbers for prices.
- **Sound**: tiny 8-bit blips (generate with jsfxr-style synthesis or ship
  small .wav files), mute toggle, muted by default until first interaction.
- **CRT flourish** (cheap wins): subtle scanline overlay texture + slight
  vignette. Skip real shaders if time-pressed.

### Tone & copy — funny, cheeky, a little mean

The game taunts you. Getting picked off should sting AND make you laugh —
that's what gets shown to a colleague. Rules of voice:

- When your markout goes negative, the game says what a trading floor
  would: you were **the food**. Settlement copy pools (rotate randomly,
  never repeat twice in a row):
  - REKT: "You are the exit liquidity.", "The maker thanks you for your
    donation.", "Congratulations, you ARE the spread.", "Somebody knew
    something. It wasn't you.", "Fed. Not the central bank kind."
  - SPREAD PAID: "You paid the toll. The troll says thanks.",
    "Perfectly average. The house loves average."
  - INFORMED: "Suspiciously good. The compliance bear is watching.",
    "Did you just out-trade an octopus?"
- **Cheeky graphics to match the words**: on REKT, a pixel fish version of
  the player's avatar flops onto the maker's plate (knife-and-fork frame);
  the maker bot plays a "yum" animation and its chip stack grows. On a
  losing streak (3 REKTs), a pixel shark circles the player's desk. On
  INFORMED, the momentum dog howls and the maker's visor cracks.
- Bots trash-talk in small speech bubbles reacting to real events: maker
  after collecting your spread ("another satisfied customer"), contrarian
  when the market dumps ("told you"), random after a lucky win ("skill.").
  One bubble at a time, 3–4 s, never blocking the view.
- Leaderboard flavor: the bottom-ranked player gets a pixel-fish icon
  (a sprite, not an emoji) and the title "Chum of the Day"; the maker's
  row is labeled "the house (always wins)".
- Attract screen sets the tone immediately: "Ninety seconds. One button.
  Find out if you're a trader or a snack."
- Keep it PG and punch at the player's *trades*, never at the handle/person;
  no profanity — the wit is dry, not edgy.

### UX details
- Buttons disable (greyed, "MARKET OFFLINE" neon sign flickers off) when
  the quote stream is stale >5 s or the WS drops; auto-reconnect.
- Session state (handle, pending fills) in `localStorage`, restored on
  reload.
- A "RESEARCH DESK →" exit sign links to `http://localhost:8501`
  (make the port configurable via a `/api/config` endpoint).
- Playable with keyboard: B = buy, S = sell.
- The house edge is explained in-game in one line on the attract screen:
  "Every trade starts half a spread down. The house (maker) collects it.
  Beat the market or be the exit liquidity."

## Compose integration

Add a `game` service to `compose.yml`: same build as ingest/dashboard
(one image, different command: `uv run uvicorn game.main:app --host 0.0.0.0
--port 8000`), port `${GAME_PORT:-8000}:8000`, `depends_on` questdb healthy.
Update the Dockerfile to `COPY game ./game`. Update README with the game
URL. Do not touch the ingest or dashboard services.

## Acceptance criteria (verify each before you're done)

1. `docker compose up --build` → game on :8000, playable end to end with
   the mouse only. (Validate locally with the host stack too:
   `uv run uvicorn game.main:app --port 8000` against `localhost:9000`.)
2. A trade placed in the UI appears in QuestDB within 1 s:
   `SELECT * FROM fills WHERE strategy = '@yourhandle'` in the :9000 console.
3. The settlement grade shown in-game matches the dashboard's markout
   numbers for the same fill (spot-check one trade against the Streamlit
   leaderboard or the SQL above).
4. Kill ingest (`docker compose stop ingest`) → buttons grey out within
   ~5 s, no JS errors; restart → recovers without reload.
5. Two browser windows with different handles can play simultaneously;
   rate limits are per-handle.
6. Zero console errors; 60 fps on a laptop (check with the browser's FPS
   meter — the scene redraws, particles, and chart must not leak).
7. Screenshot test: take one screenshot of the arena mid-game. If it could
   pass for a generic web dashboard, the art direction has failed — iterate
   until it reads as a game at a glance.

## Pitfalls (learned the hard way, respect them)

- `h.offset` is microseconds here. `/1e9` silently collapses all horizons
  to zero and the numbers look plausible. Divide by `1_000_000`.
- Fills younger than the largest horizon must be excluded from settlement
  queries (`t.timestamp < dateadd('s', -30, now())`), or they match stale
  quotes.
- The tape's `side` is already flipped to the taker convention by
  ingest.py — use it as-is.
- `market_data` can be empty for the first seconds after startup — handle
  gracefully (buttons disabled, "waiting for market").
- Don't interpolate any user input into SQL. Handles only ever travel as
  bind parameters; symbols/sides through whitelists.
- The Streamlit dashboard auto-refreshes every 2 s; if you open it while
  developing, that's the query load you're seeing in QuestDB — not a bug.
