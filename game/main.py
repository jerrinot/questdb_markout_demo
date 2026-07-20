"""FastAPI bridge between the arcade frontend and live QuestDB data."""

from __future__ import annotations

import asyncio
import contextlib
import os
import re
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal

import anyio
import questdb
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from markout_sql import MARKOUT_PATH_SQL, SIGNED_MARKOUT_BPS
from pydantic import BaseModel, Field
from questdb import QuestDBError, TimestampNanos

ROOT = Path(__file__).parent
SYMBOLS = {"BTC-USD", "ETH-USD", "SOL-USD"}
HANDLE_RE = re.compile(r"^[a-zA-Z0-9_]{2,12}$")
TRADE_COOLDOWN_SECONDS = 5.0
BOT_STRATEGIES = ("maker", "momentum", "contrarian", "random")
MARKOUT = SIGNED_MARKOUT_BPS
PNL_USD = f"({MARKOUT}) * t.amount * t.price / 10000"
TOUCH_SQL = """SELECT timestamp, symbol, best_bid, best_ask
FROM market_data LATEST ON timestamp PARTITION BY symbol"""
QUOTE_HISTORY_SQL = """SELECT timestamp, best_bid, best_ask
FROM market_data
WHERE symbol = $1 AND timestamp > dateadd('s', -60, now())
ORDER BY timestamp"""
RIVALS_SQL = f"""SELECT t.strategy name, count() trades, avg({MARKOUT}) avg_bps,
 sum({PNL_USD}) pnl_usd
FROM fills t HORIZON JOIN market_data m ON (symbol) LIST (30s) AS h
WHERE t.symbol = $1 AND t.timestamp >= $2 AND t.timestamp < dateadd('s', -30, now())
 AND (t.strategy = 'maker' OR t.strategy = 'momentum'
  OR t.strategy = 'contrarian' OR t.strategy = 'random' OR t.strategy = $3)
GROUP BY t.strategy ORDER BY avg_bps DESC"""
SETTLE_SQL = f"""SELECT t.timestamp fill_ts, {MARKOUT} markout_bps
FROM fills t HORIZON JOIN market_data m ON (symbol) LIST (30s) AS h
WHERE t.strategy = $1 AND t.timestamp > dateadd('m', -5, now())
 AND t.timestamp < dateadd('s', -30, now())"""


class Trade(BaseModel):
    handle: str = Field(min_length=2, max_length=12, pattern=r"^[a-zA-Z0-9_]+$")
    symbol: Literal["BTC-USD", "ETH-USD", "SOL-USD"]
    side: Literal["buy", "sell"]


class MarketStale(Exception):
    pass


class TooManyPending(Exception):
    pass


def _query(db, sql: str, binds=()):
    with db.query(sql, list(binds)) as result:
        return result.to_pandas()


def _utc(value) -> datetime:
    if hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _iso(value) -> str:
    return _utc(value).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _grade(bps: float) -> str:
    return "informed" if bps >= 2 else "rekt" if bps <= -2 else "spread"


def _session_start(milliseconds: int | None) -> datetime:
    now = datetime.now(timezone.utc)
    if milliseconds is None:
        return now
    try:
        started = datetime.fromtimestamp(milliseconds / 1000, timezone.utc)
    except (OverflowError, OSError, TypeError, ValueError) as error:
        raise ValueError("invalid session start") from error
    if started < now - timedelta(minutes=10) or started > now + timedelta(seconds=5):
        raise ValueError("session start outside allowed window")
    return started


def _place_trade(db, trade: Trade) -> dict:
    quotes = _query(db, TOUCH_SQL)
    quote = quotes[quotes["symbol"].astype(str) == trade.symbol]
    if quote.empty:
        raise MarketStale
    row = quote.iloc[0]
    if (datetime.now(timezone.utc) - _utc(row["timestamp"])).total_seconds() > 5:
        raise MarketStale
    pending = _query(
        db,
        "SELECT count() n FROM fills WHERE strategy = $1 "
        "AND timestamp > dateadd('s', -30, now())",
        ["@" + trade.handle],
    )
    if int(pending.iloc[0]["n"]) >= 3:
        raise TooManyPending
    price = float(row["best_ask"] if trade.side == "buy" else row["best_bid"])
    amount = 10_000 / price
    fill_us = time.time_ns() // 1_000
    with db.sender() as sender:
        sender.row(
            "fills",
            symbols={"symbol": trade.symbol, "strategy": "@" + trade.handle, "side": trade.side},
            columns={"passive": False, "price": price, "amount": amount},
            at=TimestampNanos(fill_us * 1_000),
        )
        sender.flush(wait=True)
    fill_at = datetime.fromtimestamp(fill_us / 1_000_000, timezone.utc)
    return {"fill_ts": _iso(fill_at), "price": price, "amount": amount}


def _snapshot(db, symbol: str) -> tuple[dict | None, list[dict]]:
    quotes = _query(db, TOUCH_SQL)
    quote = quotes[quotes["symbol"].astype(str) == symbol]
    q = None
    if not quote.empty:
        row = quote.iloc[0]
        bid, ask = float(row["best_bid"]), float(row["best_ask"])
        q = {"type": "quote", "symbol": symbol, "bid": bid, "ask": ask,
             "mid": (bid + ask) / 2, "ts": _iso(row["timestamp"])}
    tape = _query(
        db,
        "SELECT timestamp, price, side, amount FROM trades "
        "WHERE symbol = $1 ORDER BY timestamp DESC LIMIT 16",
        [symbol],
    )
    rows = [
        {"ts": _iso(r.timestamp), "price": float(r.price), "side": str(r.side),
         "amount": float(r.amount)} for r in reversed(list(tape.itertuples(index=False)))
    ]
    return q, rows


def _quote_history(db, symbol: str) -> list[dict]:
    frame = _query(db, QUOTE_HISTORY_SQL, [symbol])
    return [
        {
            "ts": _iso(r.timestamp),
            "bid": float(r.best_bid),
            "ask": float(r.best_ask),
            "mid": (float(r.best_bid) + float(r.best_ask)) / 2,
        }
        for r in frame.itertuples(index=False)
    ]


def _markout_curve(
    db,
    fill_at: datetime,
    symbol: str,
    handle: str,
    side: str,
    *,
    now: datetime | None = None,
) -> dict:
    fill_at = _utc(fill_at)
    age = max(0.0, ((now or datetime.now(timezone.utc)) - fill_at).total_seconds())
    visible_horizon = min(30.0, age)
    frame = _query(db, MARKOUT_PATH_SQL, [fill_at, symbol, "@" + handle, side])
    points = []
    for row in frame.itertuples(index=False):
        horizon = float(row.horizon_sec)
        # HORIZON JOIN can resolve a future target to the newest known quote.
        # Match the Research Desk by hiding horizons the fill has not reached.
        if horizon > visible_horizon + 0.001:
            continue
        points.append({
            "seconds": round(horizon, 3),
            "mid": float(row.mid),
            "bps": round(float(row.signed_markout_bps), 6),
        })
    return {
        "fill_ts": _iso(fill_at),
        "age_seconds": round(age, 3),
        "settled": age >= 30.0,
        "points": points,
    }


def _rivals(db, symbol: str, since: datetime, handle: str) -> list[dict]:
    player_strategy = "@" + handle
    frame = _query(db, RIVALS_SQL, [symbol, since, player_strategy])
    observed = {
        str(row.name): {
            "trades": int(row.trades),
            "avg_bps": round(float(row.avg_bps), 2),
            "pnl_usd": round(float(row.pnl_usd), 2),
        }
        for row in frame.itertuples(index=False)
    }
    identities = [
        *[(name, name, name.upper()) for name in BOT_STRATEGIES],
        (player_strategy, "you", handle.upper()),
    ]
    rows = []
    for strategy, rival_id, label in identities:
        result = observed.get(strategy)
        rows.append({
            "id": rival_id,
            "label": label,
            "trades": result["trades"] if result else 0,
            "avg_bps": result["avg_bps"] if result else None,
            "pnl_usd": result["pnl_usd"] if result else None,
        })
    order = {name: index for index, name in enumerate((*BOT_STRATEGIES, "you"))}
    rows.sort(key=lambda row: (
        row["avg_bps"] is None,
        -(row["avg_bps"] or 0),
        order[row["id"]],
    ))
    rank = 0
    for row in rows:
        if row["avg_bps"] is not None:
            rank += 1
            row["rank"] = rank
        else:
            row["rank"] = None
    return rows


def _settlements(db, handle: str) -> list[dict]:
    frame = _query(db, SETTLE_SQL, ["@" + handle])
    rows = []
    for r in frame.itertuples(index=False):
        bps = float(r.markout_bps)
        rows.append({"type": "settlement", "fill_ts": _iso(r.fill_ts),
                     "markout_bps": round(bps, 3), "pnl_usd": round(bps, 2),
                     "grade": _grade(bps)})
    return rows


@dataclass(eq=False)
class PlayerSocket:
    ws: WebSocket
    symbol: str
    handle: str | None
    since: datetime
    seen: set[str] = field(default_factory=set)


class MarketHub:
    def __init__(self, db):
        self.db, self.clients = db, []
        self.tape_keys: dict[str, list[str]] = {}

    async def send(self, client: PlayerSocket, payload: dict) -> bool:
        try:
            await client.ws.send_json(payload)
            return True
        except Exception:
            with contextlib.suppress(ValueError):
                self.clients.remove(client)
            return False

    async def fanout(self, payload: dict, clients=None):
        targets = self.clients if clients is None else clients
        await asyncio.gather(*(self.send(c, payload) for c in list(targets)))

    async def run(self):
        slow_at = 0.0
        while True:
            await asyncio.sleep(0.25)
            clients = list(self.clients)
            for symbol in {c.symbol for c in clients}:
                try:
                    quote, tape = await anyio.to_thread.run_sync(_snapshot, self.db, symbol)
                except QuestDBError:
                    continue
                targets = [c for c in clients if c.symbol == symbol]
                if quote:
                    await self.fanout(quote, targets)
                history = self.tape_keys.setdefault(symbol, [])
                fresh = [r for r in tape if "|".join(map(str, r.values())) not in history]
                for row in fresh:
                    history.append("|".join(map(str, row.values())))
                del history[:-200]
                if fresh:
                    await self.fanout({"type": "tape", **fresh[-1], "batch": fresh}, targets)
            now = time.monotonic()
            if now < slow_at:
                continue
            slow_at = now + 2
            for client in clients:
                if not client.handle:
                    continue
                try:
                    rows = await anyio.to_thread.run_sync(
                        _rivals, self.db, client.symbol, client.since, client.handle
                    )
                    await self.send(client, {"type": "rivals", "rows": rows})
                except QuestDBError:
                    continue
            for handle in {c.handle for c in clients if c.handle}:
                try:
                    settled = await anyio.to_thread.run_sync(_settlements, self.db, handle)
                    for client in [c for c in clients if c.handle == handle]:
                        for payload in settled:
                            key = payload["fill_ts"]
                            if key not in client.seen and await self.send(client, payload):
                                client.seen.add(key)
                except QuestDBError:
                    continue


@asynccontextmanager
async def lifespan(app: FastAPI):
    db = questdb.connect(os.environ.get("QDB_CONF", "ws::addr=localhost:9000;"))
    app.state.db, app.state.hub = db, MarketHub(db)
    app.state.rate, app.state.trade_lock = {}, asyncio.Lock()
    task = asyncio.create_task(app.state.hub.run())
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        db.close()


app = FastAPI(title="Beat the Market Makers", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")


@app.get("/", include_in_schema=False)
async def index():
    return FileResponse(ROOT / "static" / "index.html")


@app.get("/api/config")
async def config():
    return {
        "research_desk_url": os.environ.get("RESEARCH_DESK_URL", "http://localhost:8501"),
        "trade_cooldown_seconds": TRADE_COOLDOWN_SECONDS,
    }


@app.post("/api/trade")
async def trade(body: Trade, request: Request):
    async with request.app.state.trade_lock:
        elapsed = time.monotonic() - request.app.state.rate.get(body.handle, -10.0)
        if elapsed < TRADE_COOLDOWN_SECONDS:
            retry_after = round(TRADE_COOLDOWN_SECONDS - elapsed, 1)
            raise HTTPException(429, "cooldown active", headers={"Retry-After": str(retry_after)})
        try:
            placed = await anyio.to_thread.run_sync(_place_trade, request.app.state.db, body)
        except MarketStale:
            raise HTTPException(409, "market data is stale") from None
        except TooManyPending:
            raise HTTPException(429, "three trades are already pending") from None
        except QuestDBError:
            raise HTTPException(503, "market service unavailable") from None
        request.app.state.rate[body.handle] = time.monotonic()
        return placed


@app.get("/api/markout")
async def markout_curve(
    request: Request,
    fill_ts: datetime,
    symbol: Literal["BTC-USD", "ETH-USD", "SOL-USD"],
    side: Literal["buy", "sell"],
    handle: str,
):
    if not HANDLE_RE.fullmatch(handle):
        raise HTTPException(422, "invalid handle")
    try:
        return await anyio.to_thread.run_sync(
            _markout_curve,
            request.app.state.db,
            fill_ts,
            symbol,
            handle,
            side,
        )
    except QuestDBError:
        raise HTTPException(503, "market service unavailable") from None


@app.websocket("/api/stream")
async def stream(
    ws: WebSocket,
    symbol: str = "BTC-USD",
    handle: str | None = None,
    since: int | None = None,
):
    if symbol not in SYMBOLS or (handle is not None and not HANDLE_RE.fullmatch(handle)):
        await ws.close(code=1008)
        return
    try:
        session_started = _session_start(since)
    except ValueError:
        await ws.close(code=1008)
        return
    await ws.accept()
    try:
        history = await anyio.to_thread.run_sync(_quote_history, ws.app.state.db, symbol)
    except QuestDBError:
        history = []
    try:
        if history:
            await ws.send_json({"type": "quote_history", "quotes": history})
    except WebSocketDisconnect:
        return
    client = PlayerSocket(ws, symbol, handle, session_started)
    ws.app.state.hub.clients.append(client)
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        with contextlib.suppress(ValueError):
            ws.app.state.hub.clients.remove(client)
