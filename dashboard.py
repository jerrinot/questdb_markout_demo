"""Read path: interactive markout explorer over QuestDB, via the pooled client.

Follows the markout cookbook recipe (HORIZON JOIN): for every simulated fill
in `fills`, measure how the mid-price from `market_data` moved at multiple
horizons around the execution, and compare the strategy bots' execution
quality. Runs in its own process with its own pool, segregated from
ingest.py. Start with:

    streamlit run dashboard.py
"""

import io
import os
from datetime import datetime, timedelta, timezone

import altair as alt
import pandas as pd
import questdb
import streamlit as st
from questdb import QuestDBError

st.set_page_config(page_title="QuestDB markout demo", layout="wide")

SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD"]
# SAMPLE BY units cannot be bind parameters, so buckets come from this
# whitelist, never from user input.
RANGES = {"15m": (15, "10s"), "1h": (60, "30s"), "4h": (240, "2m")}
GROUP_BY = {"strategy": "t.strategy", "side": "t.side", "passive": "t.passive", "symbol": "t.symbol"}

MARKOUT_BPS = """avg(CASE t.side
             WHEN 'buy'  THEN ((m.best_bid + m.best_ask) / 2 - t.price) / t.price * 10000
             WHEN 'sell' THEN (t.price - (m.best_bid + m.best_ask) / 2) / t.price * 10000
           END)"""


@st.cache_resource
def get_db():
    return questdb.connect(os.environ.get("QDB_CONF", "ws::addr=localhost:9000;"))


def query(sql, binds=None):
    with get_db().query(sql, binds or []) as result:
        return result.to_pandas()


def sql_expander(sql):
    with st.expander("SQL behind this chart"):
        st.code(sql, language="sql")


st.title("Markout explorer")
st.caption(
    "live Coinbase quotes + tape → QuestDB ← four simulated trading bots; "
    "markout measures how the mid-price moves around each fill "
    "(positive = the market moved in the trade's favor)"
)
left, right = st.columns(2)
range_label = left.segmented_control("Range", list(RANGES), default="1h") or "1h"
symbol = right.selectbox("Symbol", SYMBOLS)
minutes, bucket = RANGES[range_label]

# Controls live outside the auto-refreshing fragment: a fragment rerun would
# rebuild them and snap open dropdowns shut every two seconds.
c1, c2, c3 = st.columns([2, 1, 1])
lo, hi = c1.slider("Horizon window (seconds around the fill)", -60, 120, (-15, 30), step=5)
step = c2.selectbox("Step (seconds)", [1, 5, 10, 15], index=1)
group = c3.selectbox("Group by", list(GROUP_BY))


@st.fragment(run_every="2s")
def dashboard():
    since = datetime.now(timezone.utc) - timedelta(minutes=minutes)
    try:
        summary = query(
            "SELECT symbol, first(price) open, last(price) price, count() trades"
            " FROM trades WHERE timestamp > $1 ORDER BY symbol",
            [since],
        )
    except QuestDBError as e:
        st.info(f"no data yet — run ingest.py first ({e.code})")
        return

    for col, row in zip(st.columns(max(len(summary), 1)), summary.itertuples()):
        col.metric(
            row.symbol,
            f"{row.price:,.2f}",
            f"{(row.price - row.open) / row.open:+.2%} · {row.trades} trades",
        )

    # ---- markout curve (cookbook: HORIZON JOIN) -----------------------------
    where = ["t.timestamp > $1"]
    binds = [since]
    if group != "symbol":
        where.append("t.symbol = $2")
        binds.append(symbol)
    if hi > 0:  # skip fills too young to have quotes at the largest horizon
        where.append(f"t.timestamp < dateadd('s', -{hi}, now())")
    # h.offset is in the designated timestamp's unit: microseconds for TIMESTAMP
    markout_sql = f"""SELECT
    {GROUP_BY[group]} AS grp,
    h.offset / 1000000 AS horizon_sec,
    count() AS n,
    {MARKOUT_BPS} AS avg_markout_bps
FROM fills t
HORIZON JOIN market_data m ON (symbol)
    RANGE FROM {lo}s TO {hi}s STEP {step}s AS h
WHERE {" AND ".join(where)}
GROUP BY grp, horizon_sec
ORDER BY grp, horizon_sec"""
    try:
        mk = query(markout_sql, binds)
    except QuestDBError:
        st.info("no fills or quotes yet — restart with the new ingest.py (it adds the ticker feed and strategy bots)")
        return
    if len(mk) == 0:
        st.info("markout appears once fills are older than the largest horizon — give it a minute")
    else:
        st.altair_chart(
            alt.layer(
                alt.Chart(pd.DataFrame({"y": [0.0]})).mark_rule(strokeDash=[4, 3]).encode(y="y"),
                alt.Chart(mk.assign(grp=mk["grp"].astype(str)))
                .mark_line(point=True)
                .encode(
                    x=alt.X("horizon_sec:Q", title="seconds relative to fill"),
                    y=alt.Y("avg_markout_bps:Q", title="avg markout (bps)"),
                    color=alt.Color("grp:N", title=group),
                    tooltip=["grp", "horizon_sec", "avg_markout_bps", "n"],
                ),
            ).properties(height=300),
            use_container_width=True,
        )
        sql_expander(markout_sql)

    # ---- strategy leaderboard (cookbook: counterparty toxicity) -------------
    st.subheader("Strategy leaderboard · markout at 10s, all symbols")
    leader_sql = f"""SELECT
    t.strategy,
    count() AS fills,
    round(sum(t.amount * t.price), 0) AS notional_usd,
    round({MARKOUT_BPS}, 2) AS avg_markout_bps,
    round(sum(CASE t.side
        WHEN 'buy'  THEN ((m.best_bid + m.best_ask) / 2 - t.price) * t.amount
        WHEN 'sell' THEN (t.price - (m.best_bid + m.best_ask) / 2) * t.amount
    END), 2) AS pnl_usd
FROM fills t
HORIZON JOIN market_data m ON (symbol) LIST (10s) AS h
WHERE t.timestamp > $1 AND t.timestamp < dateadd('s', -10, now())
GROUP BY t.strategy
ORDER BY avg_markout_bps DESC"""
    st.dataframe(query(leader_sql, [since]), hide_index=True)
    sql_expander(leader_sql)

    # ---- fill drill-down ----------------------------------------------------
    st.subheader("Fill drill-down")
    st.caption("select a fill to see the mid-price path around the execution")
    fills = query(
        "SELECT timestamp, symbol, strategy, side, passive, price, amount"
        " FROM fills ORDER BY timestamp DESC LIMIT 30"
    )
    picked = st.dataframe(
        fills, hide_index=True, on_select="rerun", selection_mode="single-row", key="fill_pick"
    )
    if picked.selection.rows:
        f = fills.iloc[picked.selection.rows[0]]
        at = f["timestamp"].to_pydatetime()
        window = query(
            "SELECT timestamp, (best_bid + best_ask) / 2 AS mid FROM market_data"
            " WHERE symbol = $1 AND timestamp >= $2 AND timestamp <= $3",
            [f["symbol"], at - timedelta(seconds=60), at + timedelta(seconds=60)],
        )
        st.altair_chart(
            alt.layer(
                alt.Chart(window).mark_line().encode(
                    x=alt.X("timestamp:T", title=None),
                    y=alt.Y("mid:Q", title="mid", scale=alt.Scale(zero=False)),
                ),
                alt.Chart(fills.iloc[[picked.selection.rows[0]]]).mark_point(
                    size=120, filled=True
                ).encode(x="timestamp:T", y="price:Q", color=alt.value("#d03b3b")),
            ).properties(height=220),
            use_container_width=True,
        )
        st.caption(f"{f['strategy']} {f['side']} {f['amount']} {f['symbol']} @ {f['price']}")

    # ---- tape context -------------------------------------------------------
    candles = query(
        "SELECT timestamp, min(price) low, max(price) high, last(price) close,"
        " sum(price * amount) / sum(amount) vwap, sum(amount) volume,"
        " sum(CASE WHEN side = 'buy' THEN amount ELSE -amount END) net_flow"
        f" FROM trades WHERE symbol = $1 AND timestamp > $2 SAMPLE BY {bucket}",
        [symbol, since],
    )
    candles["volatility %"] = (candles["high"] - candles["low"]) / candles["low"] * 100

    st.subheader(f"Price · {symbol}")
    # st.line_chart pins the y-axis at zero; altair lets the domain fit the data
    st.altair_chart(
        alt.Chart(candles.melt("timestamp", ["close", "vwap"]))
        .mark_line()
        .encode(
            x=alt.X("timestamp:T", title=None),
            y=alt.Y("value:Q", title=None, scale=alt.Scale(zero=False)),
            color=alt.Color("variable:N", title=None),
        )
        .properties(height=260),
        use_container_width=True,
    )
    a, b = st.columns(2)
    a.subheader("Volume")
    a.bar_chart(candles, x="timestamp", y="volume", height=200)
    b.subheader("Order flow (buy − sell)")
    b.bar_chart(candles, x="timestamp", y="net_flow", height=200)
    st.subheader("Volatility")
    st.area_chart(candles, x="timestamp", y="volatility %", height=160)

    a, b = st.columns(2)
    a.subheader("Largest tape trades")
    a.dataframe(
        query(
            "SELECT timestamp, side, price, amount, price * amount AS notional"
            " FROM trades WHERE symbol = $1 AND timestamp > $2"
            " ORDER BY notional DESC LIMIT 5",
            [symbol, since],
        ),
        hide_index=True,
    )
    b.subheader("Recent tape trades")
    b.dataframe(
        query(
            "SELECT timestamp, side, price, amount FROM trades"
            " WHERE symbol = $1 ORDER BY timestamp DESC LIMIT 10",
            [symbol],
        ),
        hide_index=True,
    )


dashboard()

# Export the selected slice as Parquet through a polars DataFrame.
try:
    with get_db().query(
        "SELECT timestamp, symbol, side, price, amount FROM trades"
        " WHERE symbol = $1 AND timestamp > $2",
        [symbol, datetime.now(timezone.utc) - timedelta(minutes=minutes)],
    ) as result:
        buf = io.BytesIO()
        result.to_polars().write_parquet(buf)
    st.download_button("⇩ Parquet", buf.getvalue(), f"trades-{symbol}-last{minutes}m.parquet")
except QuestDBError:
    pass
