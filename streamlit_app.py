"""SC paper trading. Streamlit owns the clock, revealed prices and account."""

from __future__ import annotations

import math
import sys
from datetime import datetime
from pathlib import Path
from uuid import uuid4

import pandas as pd
import streamlit as st

ROOT = Path(__file__).resolve().parent
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))
from auto_oil.chart_ui import account_state, quote_packet, trading_chart  # noqa: E402
from auto_oil.paper_trading import ContractSpec, PaperAccount  # noqa: E402
from auto_oil.replay import (  # noqa: E402
    PERIODS,
    ReplaySession,
    prepare_bars,
    random_trading_window,
)

DATA_DIR = ROOT / "data/processed/sc_main/bars_1m"
st.set_page_config(
    page_title="原油 K 线训练", page_icon="📈", layout="wide", initial_sidebar_state="collapsed"
)
st.markdown(
    """<style>
.stApp {background:#f3f5f9;color:#182132}
[data-testid="stHeader"], [data-testid="stToolbar"] {display:none}
.block-container {padding:0!important;max-width:1190px!important;margin:auto}
[data-testid="stVerticalBlock"] {gap:0}
[data-testid="stMain"] iframe {display:block;width:100%!important;height:100vh!important;height:100dvh!important;border:0}
[data-testid="stMain"] [data-stale="true"] {opacity:1!important}
</style>""",
    unsafe_allow_html=True,
)


@st.cache_resource(show_spinner="正在载入原油分钟行情…")
def load_data(signature: tuple) -> pd.DataFrame:
    # Shared read-only tape. Positions, session and chart caches are per connection.
    frames = [pd.read_parquet(path) for path, _, _ in signature]
    return prepare_bars(pd.concat(frames, ignore_index=True)) if frames else pd.DataFrame()


signature = tuple(
    (str(p), p.stat().st_mtime_ns, p.stat().st_size)
    for p in sorted(DATA_DIR.glob("sc_main_1m_*.parquet"))
    if 2025 <= int(p.stem.rsplit("_", 1)[1]) <= datetime.now().year
)
data = load_data(signature)
if data.empty:
    st.error("没有找到 2025 年至今的分钟行情。")
    st.stop()

earliest, latest = data.dt.iat[0], data.dt.iat[-1]
gap_start = pd.Timestamp("2026-11-14 02:30")
gap_end = pd.Timestamp("2026-11-23 14:58")
has_gap = (
    earliest <= gap_start
    and latest >= gap_end
    and data.dt.searchsorted(gap_start, side="right") == data.dt.searchsorted(gap_end)
)
ss = st.session_state
ss.setdefault("period", 5)
ss.setdefault("processed", [])
DEFAULTS = dict(
    cash=1000000,
    margin=16,
    open=20,
    close=20,
    today=0,
    slip=1,
    mode="random",
    days=5,
    scope="all",
    start=str(max(earliest.date(), (latest - pd.Timedelta(days=7)).date())),
    end=str(latest.date()),
    start_time="09:00",
    end_time="15:00",
)


def validate_config(incoming):
    if not isinstance(incoming, dict) or not DEFAULTS.keys() <= incoming.keys():
        raise ValueError("请填完整训练设置。")
    c = {key: incoming[key] for key in DEFAULTS}
    if c["mode"] not in ("random", "manual") or c["scope"] not in ("all", "range"):
        raise ValueError("请选择时间范围。")
    if type(c["days"]) is not int or c["days"] not in (1, 3, 5, 10, 20, 60):
        raise ValueError("请选择随机天数。")
    for key, lo, hi in [
        ("cash", 10000, 100000000),
        ("margin", 1, 100),
        ("slip", 0, 20),
        ("open", 0, 1000),
        ("close", 0, 1000),
        ("today", 0, 1000),
    ]:
        if type(c[key]) not in (int, float) or not lo <= c[key] <= hi:
            raise ValueError("请检查资金、保证金、滑点和手续费。")
    if type(c["slip"]) is not int:
        raise ValueError("滑点须为整数。")
    try:
        start, end = [
            pd.Timestamp(datetime.strptime(c[k] + " " + c[k + "_time"], "%Y-%m-%d %H:%M"))
            for k in ("start", "end")
        ]
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("请选择正确的开始和结束时间。") from exc
    if c["mode"] == "manual" or c["scope"] == "range":
        if not earliest.date() <= start.date() <= end.date() <= latest.date():
            raise ValueError("请在行情范围内选择起止日期，结束日期不能早于开始日期。")
    if c["mode"] == "manual" and end <= start:
        raise ValueError("结束时间须晚于开始时间。")
    return c, start, end


def reset_training(config, restart=False):
    c, start, end = validate_config(config)
    if restart:
        start, end = ss.replay.bars.dt.iat[0], ss.replay.bars.dt.iat[-1]
    elif c["mode"] == "random":
        pool = data
        if c["scope"] == "range":
            pool = data.loc[data.trading_day.between(start.normalize(), end.normalize())]
        start, end = random_trading_window(pool, c["days"])
    first = data.dt.searchsorted(start)
    selected = data.iloc[first : data.dt.searchsorted(end, side="right")]
    if len(selected) < 2:
        raise ValueError("该时段不足两根分钟行情，请调整起止时间。")
    spec = ContractSpec(
        margin_rate=c["margin"] / 100,
        open_fee=c["open"],
        close_fee=c["close"],
        close_today_fee=c["today"],
        slippage_ticks=c["slip"],
    )
    account = PaperAccount(initial_cash=c["cash"], cash=c["cash"])
    # Replace the current round only after the entire request has validated.
    ss.replay = ReplaySession(selected, account, spec)
    ss.context = data.iloc[:first]
    ss.chart_session_id = uuid4().hex
    ss.training_config = c


def order_message(order):
    prefix = f"{order['操作']} {order['手数']} 手"
    if order["状态"] == "已成交":
        return f"{prefix} · 成交 {order['成交价']:.1f}"
    if order["状态"] == "待成交":
        return f"{prefix} · 已挂单 {order['委托价']:.1f}"
    return f"{prefix} · {order['状态']}"


def handle_event(event):
    action = event.get("action")
    replay = ss.replay
    if action == "sync":
        return ""
    if (
        event.get("session") != ss.chart_session_id
        or event.get("cursor") != replay.cursor
        or event.get("version") != current_version()
    ):
        raise ValueError("行情已更新，本次操作未执行，请核对最新价。")
    if action == "period":
        step = event.get("period")
        if type(step) is not int or step not in PERIODS:
            raise ValueError("请选择有效的 K 线周期。")
        ss.period = step
    elif action in ("next", "fast", "tick"):
        pending = [o for o in replay.orders if o["状态"] == "待成交"]
        count = len(replay.events)
        replay.advance_candles(ss.period, 10 if action == "fast" else 1)
        messages = [order_message(o) for o in pending if o["状态"] != "待成交"]
        if len(messages) > 1:
            messages = [f"{len(messages)} 笔委托更新，请查看账户记录"]
        return " · ".join(replay.events[count:][-1:] + messages)
    elif action in ("open_long", "open_short", "close_long", "close_short"):
        limit = event.get("limit")
        if limit is not None:
            if (
                type(limit) not in (int, float)
                or not 0 < limit <= 1000000
                or not math.isclose(limit, round(limit, 1), abs_tol=1e-8, rel_tol=0)
            ):
                raise ValueError("限价必须是大于零的 0.1 元整数倍。")
            limit = round(limit, 1)
        replay.place(action, event.get("qty"), limit)
        return order_message(replay.orders[-1])
    elif action in ("cancel", "cancel_all"):
        number = event.get("order_id")
        if action == "cancel" and (
            type(number) is not int
            or not any(o["编号"] == number and o["状态"] == "待成交" for o in replay.orders)
        ):
            raise ValueError("没有找到这笔待成交委托。")
        replay.cancel(number if action == "cancel" else None)
        return "已撤单" if action == "cancel" else "已撤销全部挂单"
    elif action == "flatten":
        replay.cancel()
        replay.flatten()
        return "已撤销挂单并全部平仓"
    elif action in ("settings", "random", "restart"):
        config = ss.training_config.copy()
        if action == "settings":
            config = event.get("config")
        elif action == "random":
            config["mode"] = "random"
        reset_training(config, restart=action == "restart")
        return "已回到本局起点" if action == "restart" else "新一局已开始"
    elif action != "records":
        raise ValueError("操作无效，请重试。")
    return ""


def current_version():
    return f"{ss.chart_session_id}.{ss.period}.{ss.replay.cursor}"


if "replay" not in ss:
    try:
        reset_training(DEFAULTS)
    except ValueError:
        reset_training(
            dict(
                DEFAULTS,
                mode="manual",
                start=str(earliest.date()),
                start_time="00:00",
                end_time="23:59",
            )
        )

# Read the widget's current value before constructing this run's component.
# Acknowledgement and chart patch travel back together in the same rerun.
event = ss.get("oil_chart")
if not isinstance(event, dict) or not isinstance(event.get("id"), str):
    event = {}
ack = event.get("id")
notice = error = ""
previous = ss.get("last_packet")
new_action = bool(ack and ack not in ss.processed)
if new_action:
    ss.processed = [*ss.processed[-255:], ack]
    try:
        notice = handle_event(event)
    except ValueError as exc:
        error = str(exc)

session = ss.replay
frame = session.chart_frame(ss.context, ss.period)
use_patch = (
    new_action
    and event.get("action") != "sync"
    and previous
    and previous["version"] == event.get("version")
    and previous["session"] == ss.chart_session_id
    and previous["period"] == ss.period
)
version = current_version()
packet = quote_packet(frame, ss.period, version, previous if use_patch else None)
ss.last_packet = dict(
    version=version, last=frame.dt.iat[-1], period=ss.period, session=ss.chart_session_id
)
state = account_state(session, with_curve=event.get("action") in ("records", "flatten"))
state.update(
    ack=ack,
    notice=notice,
    error=error,
    cursor=session.cursor,
    complete=bool(session.candle_complete(ss.period)),
    config=ss.training_config,
    earliest=earliest.strftime("%Y-%m-%d %H:%M"),
    latest=latest.strftime("%Y-%m-%d %H:%M"),
    data_gap="11 月 14 日夜盘结束后，行情跳至 2026 年 11 月 23 日 14:58。" if has_gap else "",
)
trading_chart(session, ss.chart_session_id, ss.period, state, packet)
