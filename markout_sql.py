"""Shared QuestDB expressions and queries for selected-fill markout paths."""

SIGNED_MARKOUT_BPS = """CASE t.side
             WHEN 'buy'  THEN ((m.best_bid + m.best_ask) / 2 - t.price) / t.price * 10000
             WHEN 'sell' THEN (t.price - (m.best_bid + m.best_ask) / 2) / t.price * 10000
           END"""

MARKOUT_PATH_SQL = f"""SELECT
    h.offset / 1000000 AS horizon_sec,
    (m.best_bid + m.best_ask) / 2 AS mid,
    {SIGNED_MARKOUT_BPS} AS signed_markout_bps
FROM fills t
HORIZON JOIN market_data m ON (symbol)
    RANGE FROM -15s TO 30s STEP 1s AS h
WHERE t.timestamp = $1 AND t.symbol = $2 AND t.strategy = $3 AND t.side = $4
ORDER BY horizon_sec"""
