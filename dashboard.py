"""Read path: interactive markout explorer over QuestDB, via the pooled client.

Follows the markout cookbook recipe (HORIZON JOIN): for every simulated fill
in `fills`, measure how the mid-price from `market_data` moved at multiple
horizons around the execution, and compare the strategy bots' execution
quality. Runs in its own process with its own pool, segregated from
ingest.py. Start with:

    streamlit run dashboard.py
"""

import io
import math
import os
import re
from datetime import datetime, timedelta, timezone

import altair as alt
import pandas as pd
import polars as pl  # Eager import avoids first-load races with Altair's fragment thread.
import questdb
import streamlit as st
from markout_sql import MARKOUT_PATH_SQL, SIGNED_MARKOUT_BPS
from questdb import QuestDBError

st.set_page_config(page_title="Research Desk · QuestDB markout demo", page_icon="📈", layout="wide")

SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD"]
BOT_STRATEGIES = {"maker", "momentum", "contrarian", "random"}
HANDLE_RE = re.compile(r"^[a-zA-Z0-9_]{2,12}$")
GAME_URL = os.environ.get("GAME_URL", "http://localhost:8000")
# SAMPLE BY units cannot be bind parameters, so buckets come from this
# whitelist, never from user input.
RANGES = {"15m": (15, "10s"), "1h": (60, "30s"), "4h": (240, "2m")}
GROUP_BY = {"strategy": "t.strategy", "side": "t.side", "passive": "t.passive", "symbol": "t.symbol"}

MARKOUT_BPS = f"avg({SIGNED_MARKOUT_BPS})"
PNL_USD = """CASE t.side
             WHEN 'buy'  THEN ((m.best_bid + m.best_ask) / 2 - t.price) * t.amount
             WHEN 'sell' THEN (t.price - (m.best_bid + m.best_ask) / 2) * t.amount
           END"""
GRADE_COLORS = {"informed": "#2fbf8f", "spread": "#e4b84f", "rekt": "#ef476f", "pending": "#24b7c2"}


@st.cache_resource
def get_db():
    return questdb.connect(os.environ.get("QDB_CONF", "ws::addr=localhost:9000;"))


def query(sql, binds=None):
    with get_db().query(sql, binds or []) as result:
        return result.to_pandas()


def sql_expander(sql):
    with st.expander("SQL behind this chart"):
        st.code(sql, language="sql")


def normalize_focus(value):
    value = str(value or "").strip()
    if not value:
        return None
    if value in BOT_STRATEGIES or value.startswith("@"):
        return value
    return f"@{value}"


def linked_session_start(value):
    try:
        started = datetime.fromtimestamp(int(value) / 1000, tz=timezone.utc)
    except (TypeError, ValueError, OSError):
        return None
    now = datetime.now(timezone.utc)
    return started if now - timedelta(hours=24) <= started <= now + timedelta(seconds=5) else None


def number(value, default=0.0):
    return default if value is None or pd.isna(value) else float(value)


def grade_for(markout_bps):
    return "informed" if markout_bps >= 2 else "rekt" if markout_bps <= -2 else "spread"


st.markdown(
    """<style>
    .grade-legend {display:flex; gap:.65rem; flex-wrap:wrap; margin:.2rem 0 1rem 0}
    .grade-chip {border:1px solid; border-radius:999px; padding:.28rem .65rem; font-size:.82rem; font-weight:650}
    .desk-note {border-left:3px solid #24b7c2; padding:.35rem .7rem; color:#aeb8c7; margin:.2rem 0 1rem 0}
    [data-testid="stMetric"] {border:1px solid rgba(128,144,170,.28); border-radius:.5rem; padding:.7rem 1rem}
    </style>""",
    unsafe_allow_html=True,
)

params = st.query_params
linked_player = str(params.get("player", ""))
if linked_player.startswith("@"):
    linked_player = linked_player[1:]
linked_focus = f"@{linked_player}" if HANDLE_RE.fullmatch(linked_player) else ""
linked_symbol = str(params.get("symbol", ""))
symbol_index = SYMBOLS.index(linked_symbol) if linked_symbol in SYMBOLS else 0
shift_started = linked_session_start(params.get("since"))

heading, navigation = st.columns([5, 1])
heading.title("Research Desk")
heading.caption("Explain the score, inspect each fill, then widen the lens to the full market.")
navigation.write("")
navigation.link_button("← Trading Pit", GAME_URL, width="stretch")

st.markdown(
    f"""<div class="grade-legend">
      <span class="grade-chip" style="color:{GRADE_COLORS['informed']};border-color:{GRADE_COLORS['informed']}">INFORMED ≥ +2 bp</span>
      <span class="grade-chip" style="color:{GRADE_COLORS['spread']};border-color:{GRADE_COLORS['spread']}">SPREAD −2 to +2 bp</span>
      <span class="grade-chip" style="color:{GRADE_COLORS['rekt']};border-color:{GRADE_COLORS['rekt']}">REKT ≤ −2 bp</span>
      <span class="grade-chip" style="color:{GRADE_COLORS['pending']};border-color:{GRADE_COLORS['pending']}">PENDING until 30s</span>
    </div>""",
    unsafe_allow_html=True,
)
with st.expander("How the game score maps to this desk"):
    st.write(
        "Every fill is compared with the market mid exactly 30 seconds later. "
        "For buys, a rising mid is positive; for sells, a falling mid is positive. "
        "At $10,000 notional, one basis point of markout is approximately one dollar of score."
    )

focus_col, symbol_col, range_col = st.columns([2, 1, 1])
focus_input = focus_col.text_input(
    "Player / strategy", value=linked_focus, placeholder="@handle or maker",
    help="Game players are stored with an @ prefix. This value is always sent to QuestDB as a bind parameter.",
)
focus_strategy = normalize_focus(focus_input)
symbol = symbol_col.selectbox("Symbol", SYMBOLS, index=symbol_index)
range_label = range_col.segmented_control("Range", list(RANGES), default="1h") or "1h"
minutes, bucket = RANGES[range_label]

# Controls live outside the auto-refreshing fragment: a fragment rerun would
# rebuild them and snap open dropdowns shut every two seconds.
with st.expander("Market-wide explorer controls"):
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

    # ---- game-aligned player score ----------------------------------------
    st.subheader("Player score · 30-second markout")
    if not focus_strategy:
        st.info("Open the Research Desk from the game, or enter a player handle above, to inspect a shift.")
    else:
        using_linked_shift = shift_started is not None and focus_strategy == linked_focus
        focus_since = shift_started if using_linked_shift else since
        scope_label = (
            f"current shift since {focus_since:%H:%M:%S} UTC"
            if using_linked_shift
            else f"last {range_label}"
        )
        st.caption(f"{focus_strategy} · {symbol} · {scope_label}")
        total_sql = """SELECT count() AS fills
FROM fills
WHERE strategy = $1 AND symbol = $2 AND timestamp >= $3"""
        player_sql = f"""SELECT
    count() AS settled,
    round({MARKOUT_BPS}, 2) AS avg_markout_bps,
    round(sum({PNL_USD}), 2) AS pnl_usd,
    sum(CASE WHEN {SIGNED_MARKOUT_BPS} >= 2 THEN 1 ELSE 0 END) AS informed,
    sum(CASE WHEN {SIGNED_MARKOUT_BPS} <= -2 THEN 1 ELSE 0 END) AS rekt,
    sum(CASE WHEN {SIGNED_MARKOUT_BPS} > -2 AND {SIGNED_MARKOUT_BPS} < 2 THEN 1 ELSE 0 END) AS spread
FROM fills t
HORIZON JOIN market_data m ON (symbol) LIST (30s) AS h
WHERE t.strategy = $1 AND t.symbol = $2 AND t.timestamp >= $3
  AND t.timestamp < dateadd('s', -30, now())"""
        total = query(total_sql, [focus_strategy, symbol, focus_since])
        scored = query(player_sql, [focus_strategy, symbol, focus_since])
        total_fills = int(number(total.iloc[0]["fills"])) if len(total) else 0
        row = scored.iloc[0] if len(scored) else {}
        settled = int(number(row.get("settled") if hasattr(row, "get") else 0))
        pending = max(0, total_fills - settled)
        avg_bps = number(row.get("avg_markout_bps") if hasattr(row, "get") else 0)
        pnl = number(row.get("pnl_usd") if hasattr(row, "get") else 0)
        informed = int(number(row.get("informed") if hasattr(row, "get") else 0))
        spread = int(number(row.get("spread") if hasattr(row, "get") else 0))
        rekt = int(number(row.get("rekt") if hasattr(row, "get") else 0))
        score, average, settled_card, pending_card = st.columns(4)
        score.metric("30S P&L", f"${pnl:+,.2f}")
        average.metric("AVG MARKOUT", f"{avg_bps:+.2f} bp")
        settled_card.metric("SETTLED", settled)
        pending_card.metric("PENDING", pending, help="Fills younger than 30 seconds are never graded early.")
        st.markdown(
            f"<div class='desk-note'>Outcomes: "
            f"<b style='color:{GRADE_COLORS['informed']}'>{informed} informed</b> · "
            f"<b style='color:{GRADE_COLORS['spread']}'>{spread} spread</b> · "
            f"<b style='color:{GRADE_COLORS['rekt']}'>{rekt} rekt</b></div>",
            unsafe_allow_html=True,
        )
        with st.expander("SQL behind the player score"):
            st.code(player_sql, language="sql")

    # ---- fill drill-down ----------------------------------------------------
    st.subheader("Fill drill-down · signed markout path")
    st.caption("Select a fill. The chart uses the same side-aware sign and ±2 bp grades as the game.")
    fill_where = ["symbol = $1"]
    fill_binds = [symbol]
    if focus_strategy:
        fill_binds.append(focus_strategy)
        fill_where.append(f"strategy = ${len(fill_binds)}")
    fill_sql = (
        "SELECT timestamp, symbol, strategy, side, passive, price, amount"
        f" FROM fills WHERE {' AND '.join(fill_where)} ORDER BY timestamp DESC LIMIT 30"
    )
    fills = query(fill_sql, fill_binds)
    if len(fills) == 0:
        st.info("No fills match this player and symbol yet.")
    else:
        fills["timestamp"] = pd.to_datetime(fills["timestamp"], utc=True)
        ages = (pd.Timestamp.now(tz="UTC") - fills["timestamp"]).dt.total_seconds()
        fills["status"] = ages.map(
            lambda age: f"PENDING · {max(0, math.ceil(30 - age))}s" if age < 30 else "SETTLED"
        )
        fills["notional_usd"] = fills["price"] * fills["amount"]
        display_fills = fills[
            ["timestamp", "strategy", "side", "status", "price", "notional_usd"]
        ].copy()
        picked = st.dataframe(
            display_fills,
            hide_index=True,
            on_select="rerun",
            selection_mode="single-row",
            key="fill_pick",
            column_config={
                "timestamp": st.column_config.DatetimeColumn("fill time", format="HH:mm:ss.SSS"),
                "strategy": "strategy",
                "side": "side",
                "status": "30s status",
                "price": st.column_config.NumberColumn("fill price", format="%.2f"),
                "notional_usd": st.column_config.NumberColumn("notional", format="$%.0f"),
            },
            width="stretch",
        )
        if not picked.selection.rows:
            st.markdown("<div class='desk-note'>Choose a row above to reconstruct its markout path.</div>", unsafe_allow_html=True)
        else:
            f = fills.iloc[picked.selection.rows[0]]
            at = f["timestamp"].to_pydatetime()
            age_seconds = max(0.0, (datetime.now(timezone.utc) - at).total_seconds())
            path = query(MARKOUT_PATH_SQL, [at, str(f["symbol"]), str(f["strategy"]), str(f["side"])])
            # HORIZON JOIN can match the newest known quote for a future target.
            # Never draw those points for fills that have not actually aged to 30s.
            visible_horizon = min(30.0, age_seconds)
            path = path[path["horizon_sec"] <= visible_horizon + 0.001].copy()
            if len(path) == 0:
                st.info("Waiting for enough quote history to reconstruct this fill.")
            else:
                latest_bps = number(path.iloc[-1]["signed_markout_bps"])
                settled_fill = age_seconds >= 30
                outcome = grade_for(latest_bps) if settled_fill else "pending"
                side = str(f["side"]).upper()
                notional = number(f["price"]) * number(f["amount"])
                execution, age_card, markout_card, outcome_card = st.columns(4)
                execution.metric("EXECUTION", f"{side} @ {number(f['price']):,.2f}", f"${notional:,.0f} notional")
                age_card.metric("AGE", f"{age_seconds:.1f}s")
                markout_card.metric("30S MARKOUT" if settled_fill else "RUNNING MARKOUT", f"{latest_bps:+.2f} bp")
                outcome_card.metric("OUTCOME", outcome.upper())
                st.markdown(
                    f"<div class='grade-chip' style='display:inline-block;color:{GRADE_COLORS[outcome]};"
                    f"border-color:{GRADE_COLORS[outcome]}'>{outcome.upper()} · "
                    f"{'final @30s' if settled_fill else f'{max(0, math.ceil(30 - age_seconds))}s to settlement'}</div>",
                    unsafe_allow_html=True,
                )

                values = path["signed_markout_bps"].astype(float)
                y_min = min(-3.0, float(values.min()))
                y_max = max(3.0, float(values.max()))
                padding = max(0.5, (y_max - y_min) * 0.08)
                y_min -= padding
                y_max += padding
                bands = pd.DataFrame([
                    {"zone": "REKT", "y0": y_min, "y1": -2.0, "color": GRADE_COLORS["rekt"]},
                    {"zone": "SPREAD", "y0": -2.0, "y1": 2.0, "color": GRADE_COLORS["spread"]},
                    {"zone": "INFORMED", "y0": 2.0, "y1": y_max, "color": GRADE_COLORS["informed"]},
                ])
                band_chart = alt.Chart(bands).mark_rect(opacity=0.09).encode(
                    y=alt.Y("y0:Q", scale=alt.Scale(domain=[y_min, y_max]), title="signed markout (bp) · positive is good"),
                    y2="y1:Q",
                    color=alt.Color("color:N", scale=None, legend=None),
                )
                threshold_chart = alt.Chart(pd.DataFrame([
                    {"level": -2.0, "color": GRADE_COLORS["rekt"]},
                    {"level": 2.0, "color": GRADE_COLORS["informed"]},
                ])).mark_rule(strokeDash=[6, 4]).encode(
                    y="level:Q", color=alt.Color("color:N", scale=None, legend=None)
                )
                zero_chart = alt.Chart(pd.DataFrame({"level": [0.0]})).mark_rule(
                    color="#8b95a7", strokeDash=[2, 3]
                ).encode(y="level:Q")
                time_rules = alt.Chart(pd.DataFrame([
                    {"horizon_sec": 0.0, "event": "fill", "color": "#e4b84f"},
                    {"horizon_sec": 30.0, "event": "settlement", "color": "#9aa6b8"},
                ])).mark_rule(strokeDash=[4, 4]).encode(
                    x="horizon_sec:Q",
                    color=alt.Color("color:N", scale=None, legend=None),
                    tooltip=["event:N", "horizon_sec:Q"],
                )
                path_chart = alt.Chart(path).mark_line(point=True, color="#24b7c2").encode(
                    x=alt.X("horizon_sec:Q", title="seconds relative to fill", scale=alt.Scale(domain=[-15, 30])),
                    y=alt.Y("signed_markout_bps:Q", scale=alt.Scale(domain=[y_min, y_max])),
                    tooltip=[
                        alt.Tooltip("horizon_sec:Q", title="seconds", format=".0f"),
                        alt.Tooltip("signed_markout_bps:Q", title="markout bp", format="+.2f"),
                        alt.Tooltip("mid:Q", title="market mid", format=",.2f"),
                    ],
                )
                st.altair_chart(
                    alt.layer(band_chart, threshold_chart, zero_chart, time_rules, path_chart)
                    .properties(height=330)
                    .resolve_scale(color="independent"),
                    width="stretch",
                )
                st.caption(
                    f"Gold vertical line = {side} fill at t=0 · grey line = game settlement at t=30s · "
                    "the shaded bands use the exact game grade boundaries."
                )
                sql_expander(MARKOUT_PATH_SQL)

    # ---- market-wide markout explorer --------------------------------------
    st.divider()
    st.header("Market-wide explorer")
    st.caption("Aggregate behavior across strategies. Adjust its horizon, step, and grouping in the controls above.")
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
        st.info("No mature fills or quotes are available for this horizon yet.")
        return
    if len(mk) == 0:
        st.info("Markout appears once fills are older than the largest horizon — give it a minute.")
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
            width="stretch",
        )
        sql_expander(markout_sql)

    # ---- strategy leaderboard (cookbook: counterparty toxicity) -------------
    st.subheader("Strategy leaderboard · markout at 30s, all symbols")
    leader_sql = f"""SELECT
    t.strategy,
    count() AS fills,
    round(sum(t.amount * t.price), 0) AS notional_usd,
    round({MARKOUT_BPS}, 2) AS avg_markout_bps,
    round(sum({PNL_USD}), 2) AS pnl_usd
FROM fills t
HORIZON JOIN market_data m ON (symbol) LIST (30s) AS h
WHERE t.timestamp > $1 AND t.timestamp < dateadd('s', -30, now())
GROUP BY t.strategy
ORDER BY avg_markout_bps DESC"""
    st.dataframe(query(leader_sql, [since]), hide_index=True)
    sql_expander(leader_sql)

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
        width="stretch",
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
        polars_frame: pl.DataFrame = result.to_polars()
        polars_frame.write_parquet(buf)
    st.download_button("⇩ Parquet", buf.getvalue(), f"trades-{symbol}-last{minutes}m.parquet")
except QuestDBError:
    pass
