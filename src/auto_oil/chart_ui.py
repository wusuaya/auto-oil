"""Send only revealed bars and the current paper account to the training screen."""

from dataclasses import asdict
from datetime import date, datetime
from pathlib import Path

import streamlit.components.v1 as components

_component = components.declare_component(
    "oil_mobile_v6", path=str(Path(__file__).with_name("chart_frontend"))
)


def _minute(t):
    return t.strftime("%Y-%m-%d %H:%M")


def _record(row):
    return {
        key: _minute(value)
        if isinstance(value, datetime)
        else value.isoformat()
        if isinstance(value, date)
        else value
        for key, value in row.items()
    }


def _fill_action(fill):
    if fill.offset == "开仓":
        return "开多" if fill.side == "buy" else "开空"
    return "平空" if fill.side == "buy" else "平多"


def quote_packet(frame, period, version, base=None):
    """Patches replace the old trailing candle, including when only its volume changed."""
    new_start = 0
    if base:
        new_start = (
            len(frame) if base["version"] == version else frame.dt.searchsorted(base["last"])
        )
    part = frame.iloc[new_start:]
    records = []
    if not part.empty:
        data = part[["open", "high", "low", "close", "volume"]].copy()
        data.columns = ["o", "h", "l", "c", "v"]
        data["t"] = part.dt.dt.strftime("%Y-%m-%d %H:%M")
        if period == 1440:
            data["d"] = part.trading_day.dt.strftime("%Y-%m-%d")
        records = data.to_dict("records")
    return dict(
        rows=records, size=len(frame), base=base["version"] if base else None, version=version
    )


def account_state(session, with_curve=False):
    bar, account, spec = session.bar, session.account, session.spec
    price = float(bar.close)
    equity = account.equity(price, spec)
    pending = [o for o in session.orders if o["状态"] == "待成交"]
    long_qty = sum(p.side == 1 for p in account.positions)
    short_qty = len(account.positions) - long_qty
    state = dict(
        net_pnl=round(equity - account.initial_cash, 2),
        realized_pnl=round(account.realized_pnl, 2),
        cash=account.initial_cash,
        equity=round(equity, 2),
        fees=round(account.total_fees, 2),
        returns=(equity / account.initial_cash - 1) * 100,
        available=round(account.available(price, spec), 2),
        margin=round(account.margin(price, spec), 2),
        pnl=round(account.unrealized_pnl(price, spec), 2),
        price=price,
        spec=asdict(spec),
        contract=str(bar.contract),
        long=long_qty,
        short=short_qty,
        close_long=long_qty - sum(o["手数"] for o in pending if o["操作"] == "平多"),
        close_short=short_qty - sum(o["手数"] for o in pending if o["操作"] == "平空"),
        pending_count=len(pending),
        positions=[_record(asdict(p)) for p in account.positions],
        orders=[_record(o) for o in session.orders],
        fills=[_record(f) for f in account.fill_records()],
        events=session.events,
        finished=session.finished,
        time=_minute(bar["dt"]),
        range=f"{_minute(session.bars.dt.iat[0])} — {_minute(session.bars.dt.iat[-1])}",
        progress=(session.cursor + 1) / len(session.bars),
    )
    if with_curve:
        state["curve"] = [[_minute(p["时间"]), round(p["权益"], 2)] for p in session.equity_curve]
    return state


def trading_chart(session, session_id, period, state, packet):
    # Keep real minute timestamps for marker placement, including overnight sessions.
    markers = [
        dict(t=_minute(f.timestamp), price=f.price, side=f.side, label=_fill_action(f))
        for f in session.account.fills
    ]
    levels = []
    for direction, label in [(1, "多均"), (-1, "空均")]:
        prices = [p.open_price for p in session.account.positions if p.side == direction]
        if prices:
            levels.append(
                dict(
                    price=sum(prices) / len(prices),
                    label=label,
                    side="buy" if direction == 1 else "sell",
                )
            )
    levels.extend(
        dict(
            price=o["委托价"], label=o["操作"] + "挂", side="buy" if o["方向"] == "买入" else "sell"
        )
        for o in session.orders
        if o["状态"] == "待成交"
    )
    return _component(
        state=state,
        markers=markers,
        levels=levels,
        session_id=session_id,
        period=period,
        key="oil_chart",
        default=None,
        **packet,
    )
