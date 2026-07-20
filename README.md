# QuestDB markout demo

Post-trade markout analysis on live crypto market data, built on the QuestDB
Python client (5.0 pooled API). The demo includes an arcade game and two
analytics/ingestion programs that mimic a deployment with
segregated ingestion and query paths, following the
[markout cookbook recipe](https://questdb.com/docs/cookbook/sql/finance/markout/).

Actors:

- **Coinbase feed** (`ingest.py`): live quotes into `market_data` (best
  bid/ask from the ticker channel) and the public tape into `trades`, with a
  `dataframe()` backfill of the last 1,000 trades per symbol. Shows `query()`
  DDL with dedup, pooled `sender()` rows, and connection/rejection listeners.
- **Four strategy bots** (also `ingest.py`): momentum, contrarian, random
  takers and a passive maker, each a thread with its own sender lease,
  writing simulated executions to `fills`.
- **Research Desk** (`dashboard.py`): a Streamlit app in its own process
  with its own pool. The game deep-links its player, symbol, and shift start;
  the desk shows the matching 30-second score, pending fills, and a signed
  per-fill markout path with the same informed/spread/rekt bands. A broader
  `HORIZON JOIN` explorer, 30-second strategy leaderboard, and tape context
  (price/VWAP, volume, order flow, volatility, trade tables) sit below it.
  A Parquet download exports the selected slice via
  `to_polars()`, so all three DataFrame paths are exercised: pandas in,
  pandas out, polars out.
- **Beat the Market Makers** (`game/`): a 90-second Phaser arcade game on the
  same live tape. Place $10,000 taker fills, watch the running 30-second
  markout resolve, and compete with four explained bot strategies. A live rival
  board ranks you and the bots by average +30-second markout over the same
  symbol and shift window. Each bot has generated four-frame arcade reactions that
  celebrate its own P&L, sulk on losses, and taunt or panic as its standing
  versus you moves.
  The jumbotron toggles between live market candles
  and the selected fill's signed markout curve from -15 seconds through the
  +30-second settlement. The game and Research Desk share the same 1-second
  `HORIZON JOIN` query. FastAPI supplies the trade and curve endpoints and fans
  live QuestDB data out over WebSockets.

## Run with Docker (one command)

```bash
git clone --recurse-submodules --shallow-submodules <this-repo>
cd questdb_markout_demo
docker compose up --build
```

For an existing checkout whose submodules are missing, initialize them first:

```bash
git submodule update --init --recursive
```

Game on <http://localhost:8000>, dashboard on <http://localhost:8501>, and
QuestDB web console on <http://localhost:9000> (override with `GAME_PORT`,
`DASHBOARD_PORT`, or `QDB_HTTP_PORT`).
The first build compiles the vendored client and takes a few minutes.

## Run locally

Needs [uv](https://docs.astral.sh/uv/), a Rust toolchain (the unreleased 5.0
client builds from the vendored submodule), and a QuestDB with QWP support
listening on localhost:9000.

```bash
git clone --recurse-submodules --shallow-submodules <this-repo>
cd questdb_markout_demo

# write path (uv builds the client and installs everything on first run)
uv run ingest.py

# read path, in another terminal
uv run streamlit run dashboard.py

# arcade frontend, in another terminal
uv run uvicorn game.main:app --port 8000
```

Point either process elsewhere with `QDB_CONF`, e.g.
`QDB_CONF="wss::addr=db.example.com:9000;token=...;" python3 ingest.py`.

Once the 5.0 client is published on PyPI, the submodule and the
`[tool.uv.sources]` section in `pyproject.toml` go away and this becomes
pure `uv run`.
