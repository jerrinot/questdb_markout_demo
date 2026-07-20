# QuestDB markout demo

Post-trade markout analysis on live crypto market data, built on the QuestDB
Python client (5.0 pooled API). Two small programs mimic a deployment with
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
- **Markout explorer** (`dashboard.py`): a Streamlit app in its own process
  with its own pool. `HORIZON JOIN` measures how the mid-price moves around
  every fill: an interactive markout curve (adjustable horizon window, step,
  and grouping, with the generated SQL shown under each chart), a strategy
  leaderboard with PnL, click-a-fill drill-down to the quote path around an
  execution, plus tape context (price/VWAP, volume, order flow, volatility,
  trade tables). A Parquet download exports the selected slice via
  `to_polars()`, so all three DataFrame paths are exercised: pandas in,
  pandas out, polars out.

## Run with Docker (one command)

```bash
git clone --recurse-submodules --shallow-submodules <this-repo>
cd questdb_markout_demo
docker compose up --build
```

Dashboard on <http://localhost:8501>, QuestDB web console on
<http://localhost:9000> (override with `DASHBOARD_PORT` / `QDB_HTTP_PORT`).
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
```

Point either process elsewhere with `QDB_CONF`, e.g.
`QDB_CONF="wss::addr=db.example.com:9000;token=...;" python3 ingest.py`.

Once the 5.0 client is published on PyPI, the submodule and the
`[tool.uv.sources]` section in `pyproject.toml` go away and this becomes
pure `uv run`.
