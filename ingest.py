"""Write path: live Coinbase market data into QuestDB, plus simulated traders.

Actors:
- The Coinbase feed -> `trades` (public tape) and `market_data` (best bid/ask).
- Four strategy bots (one thread and one sender lease each) -> `fills`.
  Their execution quality is compared in the dashboard's markout explorer.

Showcases the pooled Python client's ingestion surfaces:
- query()      for DDL (create tables with dedup)
- dataframe()  to backfill recent history in one columnar call
- sender()     row-by-row streaming, concurrently from several threads
"""

import json
import os
import random
import sys
import threading
import time
import urllib.request
from datetime import datetime

import pandas as pd
import questdb
from questdb import QuestDBError, TimestampNanos
from websocket import create_connection

CONF = os.environ.get("QDB_CONF", "ws::addr=localhost:9000;")
PRODUCTS = ["BTC-USD", "ETH-USD", "SOL-USD"]
FEED = "wss://ws-feed.exchange.coinbase.com"
REST = "https://api.exchange.coinbase.com/products/{}/trades?limit=1000"

# Coinbase reports the maker side of each match; flip to the taker
# (aggressor) convention that markout analysis assumes.
TAKER = {"buy": "sell", "sell": "buy"}

quotes = {}  # symbol -> (best_bid, best_ask); whole-tuple writes, no lock needed
stop = threading.Event()

# Dedup makes backfill re-runs and at-least-once replay idempotent.
DDLS = [
    """
    CREATE TABLE IF NOT EXISTS trades (
      timestamp TIMESTAMP, symbol SYMBOL, side SYMBOL,
      price DOUBLE, amount DOUBLE
    ) TIMESTAMP(timestamp) PARTITION BY DAY WAL
      DEDUP UPSERT KEYS(timestamp, symbol, side, price, amount)
    """,
    """
    CREATE TABLE IF NOT EXISTS market_data (
      timestamp TIMESTAMP, symbol SYMBOL,
      best_bid DOUBLE, best_ask DOUBLE
    ) TIMESTAMP(timestamp) PARTITION BY DAY WAL
      DEDUP UPSERT KEYS(timestamp, symbol)
    """,
    """
    CREATE TABLE IF NOT EXISTS fills (
      timestamp TIMESTAMP, symbol SYMBOL, strategy SYMBOL, side SYMBOL,
      passive BOOLEAN, price DOUBLE, amount DOUBLE
    ) TIMESTAMP(timestamp) PARTITION BY DAY WAL
      DEDUP UPSERT KEYS(timestamp, symbol, strategy, side, price, amount)
    """,
]


def parse_time(iso: str) -> datetime:
    return datetime.fromisoformat(iso.replace("Z", "+00:00"))


def fetch_json(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": "questdb-python-demo"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.load(resp)


def backfill(db: questdb.QuestDB) -> None:
    frames = []
    for product in PRODUCTS:
        raw = pd.DataFrame(fetch_json(REST.format(product)))
        raw["symbol"] = product
        frames.append(raw)
    raw = pd.concat(frames)
    df = pd.DataFrame(
        {
            "timestamp": pd.to_datetime(raw["time"], utc=True, format="ISO8601"),
            "symbol": pd.Categorical(raw["symbol"]),
            "side": pd.Categorical(raw["side"].map(TAKER)),
            "price": raw["price"].astype(float),
            "amount": raw["size"].astype(float),
        }
    )
    db.dataframe(df, table_name="trades", symbols=["symbol", "side"], at="timestamp")
    print(f"backfilled {len(df)} trades via dataframe()")


# ---- strategy bots ----------------------------------------------------------

BOTS = {  # name -> decide(rnd, mid, previous_mid) -> "buy" | "sell" | None
    "momentum": lambda rnd, mid, prev: None if prev in (None, mid) else ("buy" if mid > prev else "sell"),
    "contrarian": lambda rnd, mid, prev: None if prev in (None, mid) else ("sell" if mid > prev else "buy"),
    "random": lambda rnd, mid, prev: rnd.choice(["buy", "sell"]),
    "maker": lambda rnd, mid, prev: rnd.choice(["buy", "sell"]),  # passive
}


def bot(db: questdb.QuestDB, strategy: str) -> None:
    """One simulated trader: its own sender lease, a fill every ~2s."""
    passive = strategy == "maker"
    decide = BOTS[strategy]
    rnd = random.Random(strategy)
    prev = {}
    with db.sender() as sender:
        while not stop.wait(1.5 + rnd.random()):
            symbol = rnd.choice(PRODUCTS)
            quote = quotes.get(symbol)
            if quote is None:
                continue
            bid, ask = quote
            mid = (bid + ask) / 2
            side = decide(rnd, mid, prev.get(symbol))
            prev[symbol] = mid
            if side is None:
                continue
            # Takers cross the spread; the maker is assumed filled at the touch.
            # ponytail: passive fills at the touch on a timer; wire them to tape
            # crossings for realistic fill timing.
            price = (bid if side == "buy" else ask) if passive else (ask if side == "buy" else bid)
            sender.row(
                "fills",
                symbols={"symbol": symbol, "strategy": strategy, "side": side},
                columns={"passive": passive, "price": price, "amount": round(rnd.uniform(0.01, 0.5), 4)},
                at=TimestampNanos.now(),
            )
            sender.flush()


# ---- live feed --------------------------------------------------------------

def stream(db: questdb.QuestDB, total: int) -> None:
    ws = create_connection(FEED, timeout=30)
    ws.send(json.dumps({"type": "subscribe", "product_ids": PRODUCTS, "channels": ["matches", "ticker"]}))
    with db.sender() as sender:
        last_flush = time.monotonic()
        while True:
            msg = json.loads(ws.recv())
            kind = msg.get("type")
            if kind in ("match", "last_match"):
                sender.row(
                    "trades",
                    symbols={"symbol": msg["product_id"], "side": TAKER[msg["side"]]},
                    columns={"price": float(msg["price"]), "amount": float(msg["size"])},
                    at=parse_time(msg["time"]),
                )
            elif kind == "ticker" and "time" in msg:
                bid, ask = float(msg["best_bid"]), float(msg["best_ask"])
                quotes[msg["product_id"]] = (bid, ask)
                sender.row(
                    "market_data",
                    symbols={"symbol": msg["product_id"]},
                    columns={"best_bid": bid, "best_ask": ask},
                    at=parse_time(msg["time"]),
                )
            else:
                continue
            # The 5.0 client auto-flushes on its own cadence by default; we
            # still flush explicitly to bound latency and drive the counter.
            now = time.monotonic()
            if len(sender) >= 200 or now - last_flush >= 0.5:
                total += len(sender)
                sender.flush()
                last_flush = now
                print(f"\r{total} live rows ingested", end="", flush=True)


def main() -> None:
    db = questdb.connect(
        CONF,
        # The feed thread and the four bots hold sender leases concurrently,
        # whatever conf string QDB_CONF supplies.
        sender_pool_max=8,
        connection_listener=lambda e: print(
            f"\n[conn] {e.kind} {e.host}:{e.port} {e.cause_msg or ''}"
        ),
        error_handler=lambda e: print(
            f"\n[rejected] {e.category.tag} ({e.applied_policy.tag}): {e.message}",
            file=sys.stderr,
        ),
    )
    with db:
        for ddl in DDLS:
            with db.query(ddl) as result:
                result.to_pandas()  # statement result carries no rows; drain it
        backfill(db)
        bots = [threading.Thread(target=bot, args=(db, name), daemon=True) for name in BOTS]
        for t in bots:
            t.start()
        try:
            while True:  # the public feed drops idle connections; reconnect forever
                try:
                    stream(db, 0)
                except QuestDBError:
                    raise
                except Exception as e:
                    print(f"\nfeed error: {e}; reconnecting in 3s", file=sys.stderr)
                    time.sleep(3)
        finally:
            stop.set()  # let bots close their leases so db.close() does not wait
            for t in bots:
                t.join(timeout=3)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nbye")
    except QuestDBError as e:
        print(f"QuestDB error {e.code} (in_doubt={e.in_doubt}): {e}", file=sys.stderr)
        sys.exit(1)
