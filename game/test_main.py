"""Focused backend contract tests that do not require a running QuestDB."""

from __future__ import annotations

import asyncio
import unittest
from datetime import datetime, timedelta, timezone

import pandas as pd
from pydantic import ValidationError

from game import main


class Result:
    def __init__(self, frame):
        self.frame = frame

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def to_pandas(self):
        return self.frame


class Sender:
    def __init__(self):
        self.row_args = None
        self.wait = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def row(self, *args, **kwargs):
        self.row_args = (args, kwargs)

    def flush(self, *, wait=False):
        self.wait = wait


class FakeDB:
    def __init__(self, frames):
        self.frames = iter(frames)
        self.queries = []
        self.sent = Sender()

    def query(self, sql, binds):
        self.queries.append((sql, binds))
        return Result(next(self.frames))

    def sender(self):
        return self.sent


def quotes(age_seconds=0):
    return pd.DataFrame([{
        "timestamp": datetime.now(timezone.utc) - timedelta(seconds=age_seconds),
        "symbol": "BTC-USD", "best_bid": 99.0, "best_ask": 101.0,
    }])


class GameBackendTests(unittest.TestCase):
    def test_config_exposes_trade_cooldown(self):
        config = asyncio.run(main.config())
        self.assertEqual(config["trade_cooldown_seconds"], main.TRADE_COOLDOWN_SECONDS)

    def test_trade_contract_validation(self):
        trade = main.Trade(handle="Ada_7", symbol="BTC-USD", side="buy")
        self.assertEqual(trade.handle, "Ada_7")
        for handle in ("x", "spaces no", "way_too_long_handle"):
            with self.assertRaises(ValidationError):
                main.Trade(handle=handle, symbol="BTC-USD", side="buy")

    def test_buy_crosses_ask_and_waits_for_ack(self):
        db = FakeDB([quotes(), pd.DataFrame([{"n": 2}])])
        placed = main._place_trade(db, main.Trade(handle="Ada", symbol="BTC-USD", side="buy"))
        args, kwargs = db.sent.row_args
        self.assertEqual(args, ("fills",))
        self.assertEqual(kwargs["symbols"], {"symbol": "BTC-USD", "strategy": "@Ada", "side": "buy"})
        self.assertFalse(kwargs["columns"]["passive"])
        self.assertEqual(kwargs["columns"]["price"], 101.0)
        self.assertAlmostEqual(kwargs["columns"]["amount"], 10_000 / 101.0)
        self.assertTrue(db.sent.wait)
        self.assertEqual(placed["price"], 101.0)
        self.assertTrue(placed["fill_ts"].endswith("Z"))
        self.assertEqual(db.queries[1][1], ["@Ada"])

    def test_stale_market_and_pending_cap_reject_before_write(self):
        with self.assertRaises(main.MarketStale):
            main._place_trade(
                FakeDB([quotes(age_seconds=6)]),
                main.Trade(handle="Ada", symbol="BTC-USD", side="sell"),
            )
        db = FakeDB([quotes(), pd.DataFrame([{"n": 3}])])
        with self.assertRaises(main.TooManyPending):
            main._place_trade(db, main.Trade(handle="Ada", symbol="BTC-USD", side="sell"))
        self.assertIsNone(db.sent.row_args)

    def test_quote_history_serializes_mid_and_uses_symbol_bind(self):
        at = datetime.now(timezone.utc)
        db = FakeDB([pd.DataFrame([
            {"timestamp": at, "best_bid": 99.0, "best_ask": 101.0},
            {"timestamp": at + timedelta(seconds=1), "best_bid": 100.0, "best_ask": 102.0},
        ])])
        history = main._quote_history(db, "BTC-USD")
        self.assertEqual(db.queries[0][1], ["BTC-USD"])
        self.assertEqual([point["mid"] for point in history], [100.0, 101.0])
        self.assertTrue(history[0]["ts"].endswith("Z"))

    def test_markout_curve_uses_shared_horizon_query_and_masks_future(self):
        fill_at = datetime(2026, 7, 20, 12, 0, tzinfo=timezone.utc)
        db = FakeDB([pd.DataFrame([
            {"horizon_sec": -15.0, "mid": 100.0, "signed_markout_bps": -1.0},
            {"horizon_sec": 0.0, "mid": 101.0, "signed_markout_bps": 0.0},
            {"horizon_sec": 5.0, "mid": 102.0, "signed_markout_bps": 1.0},
            {"horizon_sec": 6.0, "mid": 103.0, "signed_markout_bps": 2.0},
            {"horizon_sec": 30.0, "mid": 104.0, "signed_markout_bps": 3.0},
        ])])
        curve = main._markout_curve(
            db, fill_at, "BTC-USD", "Ada", "buy",
            now=fill_at + timedelta(seconds=5.4),
        )
        self.assertEqual(db.queries[0][0], main.MARKOUT_PATH_SQL)
        self.assertEqual(db.queries[0][1], [fill_at, "BTC-USD", "@Ada", "buy"])
        self.assertEqual([point["seconds"] for point in curve["points"]], [-15.0, 0.0, 5.0])
        self.assertFalse(curve["settled"])
        self.assertEqual(curve["age_seconds"], 5.4)

    def test_rivals_are_scoped_and_ranked_with_missing_bots_visible(self):
        since = datetime(2026, 7, 20, 12, 0, tzinfo=timezone.utc)
        db = FakeDB([pd.DataFrame([
            {"name": "momentum", "trades": 4, "avg_bps": -1.25, "pnl_usd": -5.0},
            {"name": "maker", "trades": 5, "avg_bps": 2.5, "pnl_usd": 12.5},
            {"name": "@Ada", "trades": 2, "avg_bps": 0.75, "pnl_usd": 1.5},
        ])])
        rows = main._rivals(db, "BTC-USD", since, "Ada")
        self.assertEqual(db.queries[0][1], ["BTC-USD", since, "@Ada"])
        self.assertEqual([row["id"] for row in rows], [
            "maker", "you", "momentum", "contrarian", "random",
        ])
        self.assertEqual([row["rank"] for row in rows], [1, 2, 3, None, None])
        self.assertEqual(rows[1]["label"], "ADA")
        self.assertEqual(rows[1]["avg_bps"], 0.75)
        self.assertEqual(rows[0]["pnl_usd"], 12.5)
        self.assertIsNone(rows[-1]["pnl_usd"])
        self.assertEqual(rows[-1]["trades"], 0)

    def test_session_start_rejects_stale_and_future_values(self):
        now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
        self.assertLess(abs((datetime.now(timezone.utc) - main._session_start(now_ms)).total_seconds()), 1)
        with self.assertRaises(ValueError):
            main._session_start(now_ms - 11 * 60 * 1000)
        with self.assertRaises(ValueError):
            main._session_start(now_ms + 10 * 1000)

    def test_grade_boundaries_and_dollar_pnl(self):
        self.assertEqual(main._grade(2), "informed")
        self.assertEqual(main._grade(1.999), "spread")
        self.assertEqual(main._grade(-1.999), "spread")
        self.assertEqual(main._grade(-2), "rekt")
        frame = pd.DataFrame([{
            "fill_ts": datetime.now(timezone.utc), "markout_bps": -3.25,
        }])
        row = main._settlements(FakeDB([frame]), "Ada")[0]
        self.assertEqual(row["grade"], "rekt")
        self.assertEqual(row["pnl_usd"], -3.25)  # $10k notional makes 1 bp = $1.


if __name__ == "__main__":
    unittest.main()
