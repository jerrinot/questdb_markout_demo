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

## Run the all-in-one image

The [published image](https://hub.docker.com/r/jerrinot/questdb-markout-demo)
supports both Intel/AMD (`linux/amd64`) and Apple Silicon/ARM
(`linux/arm64`). Docker selects the right image automatically:

```bash
docker run --rm --name questdb-markout-demo \
  -p 8000:8000 \
  -p 8501:8501 \
  -p 9000:9000 \
  -v questdb-markout-data:/var/lib/questdb \
  jerrinot/questdb-markout-demo:latest
```

This starts QuestDB nightly, the Coinbase feed and strategy bots, the Research
Desk, and the game in one container.
Open the game at <http://localhost:8000>, the Research Desk at
<http://localhost:8501>, and the QuestDB web console at
<http://localhost:9000>. Stop the stack with Ctrl-C. The named volume keeps
QuestDB data between runs; omit `-v` for an ephemeral demo.

To expose QuestDB's PostgreSQL and ILP/TCP ports too, add `-p 8812:8812` and
`-p 9009:9009`. If the game or dashboard ports are remapped, pass their public
URLs so the links between the apps remain correct, for example:

```bash
-p 18000:8000 -p 18501:8501 \
-e GAME_URL=http://localhost:18000 \
-e RESEARCH_DESK_URL=http://localhost:18501
```

The image has a health check for QuestDB and both web apps. Its entrypoint
supervises all four processes, forwards shutdown signals, and stops the
container if any service exits. The first build compiles the vendored client
and takes a few minutes.

### Build locally

`--pull` refreshes the `questdb/questdb:nightly` base before the build:

```bash
git clone --recurse-submodules --shallow-submodules <this-repo>
cd questdb_markout_demo
docker build --pull -f Dockerfile.all-in-one -t questdb-markout-demo:nightly .
```

Use `questdb-markout-demo:nightly` in place of the Docker Hub image name in
the `docker run` command above.

### Publish to Docker Hub

The publishing script builds both supported architectures, pushes every tag
in a single OCI image index, and verifies that both manifests are available:

```bash
./scripts/publish-image.sh latest nightly
```

It publishes to `jerrinot/questdb-markout-demo` by default. Run
`./scripts/publish-image.sh --help` for repository, platform, base-image, and
Buildx-builder overrides. Publishing requires a Docker Hub login with push
access and a Buildx builder that supports both target architectures. The first
emulated ARM build can take substantially longer; later builds reuse BuildKit's
cache.

## Run with Docker Compose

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
Compose keeps the four processes in separate containers and is the more
convenient workflow while developing the demo.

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
