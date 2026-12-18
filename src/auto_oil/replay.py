"""Minute-clock historical paper trading; chart intervals never drive execution."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
import random

import pandas as pd

from auto_oil.paper_trading import ContractSpec, PaperAccount


# Matches the minute grids in scripts/repair_sc_minute_history.py. The older
# CSV rows are labelled by opening minute, newer rows by closing minute.
END_LABEL_CUTOFF = pd.Timestamp("2026-07-20")
PERIODS = (1, 5, 15, 30, 60, 1440)
_CHART_AGG = {
    "dt": "first",
    "open": "first",
    "high": "max",
    "low": "min",
    "close": "last",
    "volume": "sum",
    "contract": "last",
    "open_interest": "last",
    "trading_day": "last",
}


def prepare_bars(frame: pd.DataFrame, now: pd.Timestamp | None = None) -> pd.DataFrame:
    data = frame.copy()
    data["dt"] = pd.to_datetime(data["dt"])
    data["trading_day"] = pd.to_datetime(data["trading_day"])
    cutoff = now if now is not None else pd.Timestamp.now(tz="Asia/Shanghai").tz_localize(None)
    data = data.loc[data.dt.between(pd.Timestamp("2025-01-01"), cutoff)].copy()
    # Some historical SC CSV prices differ from a 0.1 tick by 0.00002.
    # Compare limits and mark positions at the same precision as the quote.
    prices = ["open", "high", "low", "close"]
    data[prices] = data[prices].round(1)
    return data.sort_values("dt").drop_duplicates("dt", keep="last").reset_index(drop=True)


def random_window(data: pd.DataFrame, days: int, rng: random.Random | None = None):
    """Pick consecutive available calendar dates, never fabricate holiday bars."""
    dates = sorted(data.dt.dt.date.unique())
    if days < 1 or days > len(dates):
        raise ValueError("所选范围内的有行情日期不足，请缩短随机时段。")
    start = (rng or random.SystemRandom()).randrange(len(dates) - days + 1)
    subset = data.loc[data.dt.dt.date.between(dates[start], dates[start + days - 1])]
    return subset.dt.iloc[0], subset.dt.iloc[-1]


def _minute_start(timestamps: pd.Series) -> pd.Series:
    """Normalize stored labels for grouping only, preserving execution times."""
    return timestamps.where(timestamps < END_LABEL_CUTOFF, timestamps - pd.Timedelta(minutes=1))


def random_trading_window(data: pd.DataFrame, days: int, rng: random.Random | None = None):
    """Sample whole consecutive SC trading days, keeping the prior night's bars.

    Require the 225 daytime minutes of each day in the window. Night sessions
    may be absent after a holiday. A partial day in the middle cannot be
    silently skipped because this function returns a *continuous* time range.
    """
    groups = data.groupby("trading_day", sort=False).dt.agg(["first", "last"])
    if days < 1 or days > len(groups):
        raise ValueError("所选范围内的交易日不足，请缩短随机时段。")
    ticks = _minute_start(data.dt)
    minute = ticks.dt.hour * 60 + ticks.dt.minute
    daytime = (
        minute.between(540, 614) | minute.between(630, 689) | minute.between(810, 899)
    ) & ticks.dt.normalize().eq(data.trading_day)
    complete = daytime.groupby(data.trading_day, sort=False).sum().eq(225)
    valid = complete.rolling(days).sum().eq(days)
    candidates = [i for i, ok in enumerate(valid) if ok]
    if not candidates:
        raise ValueError("所选范围内完整日盘不足，请扩大时间范围或缩短随机时段。")
    end = (rng or random.SystemRandom()).choice(candidates)
    return groups["first"].iat[end - days + 1], groups["last"].iat[end]


def candle_groups(source: pd.DataFrame, minutes: int) -> pd.Series:
    """Stable boundaries shared by the chart and replay clock.

    Intraday buckets use Beijing clock time, split at session gaps.
    Daily bars use the supplied exchange trading day, including night trading.
    Never merge different continuous-contract sources into one candle.
    """
    if minutes not in PERIODS:
        raise ValueError("不支持的 K 线周期")
    if minutes == 1440:
        bucket = source.trading_day.dt.normalize()
    else:
        # Use opening time for grouping only. In a closing-labelled night
        # session 00:00 still belongs to the previous 23:55–00:00 candle.
        bucket = _minute_start(source.dt).dt.floor(f"{minutes}min")
    boundary = bucket.ne(bucket.shift()) | source.contract.ne(source.contract.shift())
    if minutes != 1440:
        boundary |= source.dt.diff().gt(pd.Timedelta(minutes=1))
        boundary |= source.trading_day.ne(source.trading_day.shift())
    return boundary.cumsum()


def chart_bars(visible: pd.DataFrame, minutes: int) -> pd.DataFrame:
    """Aggregate revealed minutes only; never use future OHLC values."""
    if visible.empty:
        return visible.copy()
    if minutes == 1:
        return visible[list(_CHART_AGG)].reset_index(drop=True)
    groups = candle_groups(visible, minutes)
    return visible.groupby(groups, sort=False).agg(_CHART_AGG).reset_index(drop=True)


@dataclass
class ReplaySession:
    bars: pd.DataFrame
    account: PaperAccount = field(default_factory=PaperAccount)
    spec: ContractSpec = field(default_factory=ContractSpec)
    cursor: int = 0
    orders: list[dict] = field(default_factory=list)
    events: list[str] = field(default_factory=list)
    equity_curve: list[dict] = field(default_factory=list)

    def __post_init__(self):
        self.bars = self.bars.reset_index(drop=True)
        if self.bars.empty:
            raise ValueError("所选时间段没有行情，请选择其他日期。")
        self._ends: dict[int, pd.Index] = {}
        self._context: pd.DataFrame | None = None
        self._charts: dict[int, tuple[int, int, pd.DataFrame]] = {}
        self.record_equity()

    @property
    def bar(self):
        return self.bars.iloc[self.cursor]

    @property
    def finished(self):
        return self.cursor == len(self.bars) - 1

    def record_equity(self):
        bar = self.bar
        self._record_mark(bar["dt"], float(bar.close))

    def _record_mark(self, timestamp, price):
        point = {"时间": timestamp, "权益": self.account.equity(price, self.spec)}
        if self.equity_curve and self.equity_curve[-1]["时间"] == point["时间"]:
            self.equity_curve[-1] = point
        else:
            self.equity_curve.append(point)

    def execute(self, side, quantity, price, bar, spec, note, offset="auto"):
        return self.account.execute_market(
            side,
            quantity,
            price,
            bar["dt"].to_pydatetime(),
            bar.trading_day.date(),
            str(bar.contract),
            spec,
            note,
            offset=offset,
        )

    def place(self, side: str, quantity: int, limit: float | None = None):
        actions = {
            "open_long": ("buy", "open", "开多"),
            "open_short": ("sell", "open", "开空"),
            "close_long": ("sell", "close", "平多"),
            "close_short": ("buy", "close", "平空"),
        }
        side, offset, action = actions.get(side, (side, "auto", "自动开平"))
        if self.finished and (offset != "close" or limit is not None):
            raise ValueError("本段回放已结束，可平仓或开始新练习。")
        if side not in {"buy", "sell"} or type(quantity) is not int or not 1 <= quantity <= 3:
            raise ValueError("每笔委托只允许 1–3 手。")
        if offset == "close":
            held = sum(
                lot.contract == str(self.bar.contract) and lot.side == (-1 if side == "buy" else 1)
                for lot in self.account.positions
            )
            reserved = sum(
                o["手数"]
                for o in self.orders
                if o["状态"] == "待成交"
                and o.get("开平") == "close"
                and o["方向"] == ("买入" if side == "buy" else "卖出")
            )
            if quantity > held - reserved:
                raise ValueError("可平持仓不足（已扣除待成交平仓委托），请调整手数或先撤单。")
        if limit is not None and (not pd.notna(limit) or limit <= 0):
            raise ValueError("限价必须大于零。")
        order = {
            "编号": len(self.orders) + 1,
            "提交时间": self.bar["dt"],
            "合约": str(self.bar.contract),
            "方向": "买入" if side == "buy" else "卖出",
            "操作": action,
            "开平": offset,
            "手数": quantity,
            "类型": "市价" if limit is None else "限价",
            "委托价": limit,
            "状态": "待成交",
            "成交时间": None,
            "成交价": None,
        }
        self.orders.append(order)
        if limit is None:
            try:
                fills = self.execute(
                    side,
                    quantity,
                    float(self.bar.close),
                    self.bar,
                    self.spec,
                    "回放市价：已揭示收盘价加减滑点",
                    offset=offset,
                )
                order.update(
                    {"状态": "已成交", "成交时间": self.bar["dt"], "成交价": fills[0].price}
                )
            except ValueError as exc:
                order["状态"] = f"废单：{exc}"
                raise
            finally:
                self.record_equity()

    def cancel(self, order_id: int | None = None, reason: str = "已撤单"):
        for order in self.orders:
            if order["状态"] == "待成交" and (order_id is None or order["编号"] == order_id):
                order["状态"] = reason

    def flatten(self, note="手动平仓"):
        bar = self.bar
        for direction, side in [(1, "sell"), (-1, "buy")]:
            quantity = sum(
                lot.contract == str(bar.contract) and lot.side == direction
                for lot in self.account.positions
            )
            if quantity:
                self.execute(side, quantity, float(bar.close), bar, self.spec, note, offset="close")
        self.record_equity()

    def chart_frame(self, context: pd.DataFrame, minutes: int, limit: int = 6000) -> pd.DataFrame:
        """Return the most recent revealed candles, with one cache per period.

        Context and replay data are immutable, sorted, unique minute rows.
        Rebuild from the last candle's original first minute, since a partial
        candle can span both pre-training history and the live replay cursor.
        """
        if minutes not in PERIODS or limit < 1:
            raise ValueError("K 线周期或显示数量无效。")
        if self._context is not context:
            self._charts.clear()
            self._context = context
        cached = self._charts.get(minutes)
        revealed = self.bars.iloc[: self.cursor + 1]
        if cached and cached[1] == limit and cached[0] <= self.cursor:
            previous, _, frame = cached
            if previous == self.cursor:
                return frame.copy()
            start = frame.dt.iat[-1]
            recent = revealed.iloc[revealed.dt.searchsorted(start) :]
            if start < revealed.dt.iat[0]:
                history = context.iloc[context.dt.searchsorted(start) :]
                recent = pd.concat([history, recent], ignore_index=True)
            additions = chart_bars(recent, minutes)
            frame = pd.concat([frame.iloc[:-1], additions], ignore_index=True)
        else:
            # At most 'minutes' unique minute rows can fall in any intraday
            # bucket. Include an extra bucket so the left edge cannot truncate.
            depth = (limit + 1) * minutes
            recent = revealed.tail(depth)
            if len(recent) < depth and not context.empty:
                recent = pd.concat([context.tail(depth - len(recent)), recent], ignore_index=True)
            frame = chart_bars(recent, minutes)
        frame = frame.tail(limit).reset_index(drop=True)
        self._charts[minutes] = self.cursor, limit, frame
        return frame.copy()

    def _candle_ends(self, minutes: int) -> pd.Index:
        if minutes not in self._ends:
            groups = candle_groups(self.bars, minutes)
            self._ends[minutes] = self.bars.index[groups.ne(groups.shift(-1))]
        return self._ends[minutes]

    def advance_candles(self, minutes: int, count: int = 1):
        """Finish the current partial candle, or reveal the next whole candle.

        Only timestamps/contract IDs determine the endpoint. advance() still
        matches orders and checks margin for every intervening minute.
        """
        if minutes == 1:
            self.advance(count)
            return
        ends = self._candle_ends(minutes)
        if self.finished or count < 1:
            return
        next_index = ends.searchsorted(self.cursor, side="right")
        target = ends[min(next_index + count - 1, len(ends) - 1)]
        self.advance(int(target) - self.cursor)

    def candle_complete(self, minutes: int) -> bool:
        return minutes == 1 or self.finished or self.cursor in self._candle_ends(minutes)

    def advance(self, steps: int = 1):
        # Scan the minute tape once. Avoid building multiple mixed-type pandas
        # Series per minute, particularly when fast-forwarding entire days.
        current_contract = str(self.bars.contract.iat[self.cursor])
        pending = [o for o in self.orders if o["状态"] == "待成交"]
        start = self.cursor + 1
        for bar in self.bars.iloc[start : start + max(0, steps)].itertuples(index=False):
            if current_contract != str(bar.contract):
                self.flatten("主连合约/来源切换：按旧合约最后可见价格平仓")
                self.cancel(reason="已撤：主连合约/来源切换")
                current_contract = str(bar.contract)
                pending.clear()
                self.events.append(f"{bar.dt:%m-%d %H:%M} 合约/来源切换，旧持仓已平、委托已撤。")
            self.cursor += 1
            for order in pending:
                if order["状态"] != "待成交" or order["提交时间"] >= bar.dt:
                    continue
                buy = order["方向"] == "买入"
                limit = order["委托价"]
                touched = float(bar.low) <= limit if buy else float(bar.high) >= limit
                if not touched:
                    continue
                price = min(limit, float(bar.open)) if buy else max(limit, float(bar.open))
                try:
                    fills = self.execute(
                        "buy" if buy else "sell",
                        order["手数"],
                        price,
                        self.bar,
                        replace(self.spec, slippage_ticks=0),
                        "限价触及模拟成交",
                        offset=order.get("开平", "auto"),
                    )
                    order.update({"状态": "已成交", "成交时间": bar.dt, "成交价": fills[0].price})
                except ValueError as exc:
                    order["状态"] = f"废单：{exc}"
            if self.account.positions and self.account.available(float(bar.close), self.spec) < 0:
                self.flatten("可用资金低于零：模拟强平")
                self.cancel(reason="已撤：模拟强平")
                pending.clear()
                self.events.append(f"{bar.dt:%m-%d %H:%M} 可用资金不足，已模拟强平。")
            self._record_mark(bar.dt, float(bar.close))
        if self.finished:
            self.cancel(reason="已撤：回放结束")
