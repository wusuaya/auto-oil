import random

import pandas as pd
import pytest

from auto_oil.paper_trading import ContractSpec, PaperAccount
from auto_oil.replay import (
    PERIODS,
    ReplaySession,
    chart_bars,
    prepare_bars,
    random_trading_window,
    random_window,
)


def bars(prices=(500, 498, 502, 503, 501, 500)):
    return pd.DataFrame(
        {
            "dt": pd.date_range("2025-01-02 09:00", periods=len(prices), freq="min"),
            "trading_day": pd.Timestamp("2025-01-02"),
            "contract": "SC2501",
            "open": prices,
            "high": [p + 1 for p in prices],
            "low": [p - 1 for p in prices],
            "close": prices,
            "volume": 10,
            "open_interest": 100,
        }
    )


def test_fast_forward_matches_intermediate_minute_and_gap_improvement():
    replay = ReplaySession(bars())
    replay.place("buy", 1, 499)
    assert not replay.account.fills  # Never fill against already revealed prices.
    replay.advance(4)
    fill = replay.account.fills[0]
    assert fill.timestamp == pd.Timestamp("2025-01-02 09:01")
    assert fill.price == 498  # Favorable opening gap.
    assert replay.cursor == 4


def test_aggregation_cannot_reveal_future_high_or_close():
    source = bars((500, 501, 999, 700, 600, 550))
    visible = chart_bars(source.iloc[:2], 5)
    assert len(visible) == 1
    assert visible.iloc[0].high == 502
    assert visible.iloc[0].close == 501
    assert visible.iloc[0].volume == 20


def test_contract_switch_closes_at_old_price_not_new_price():
    source = bars((500, 501, 900, 901))
    source.loc[2:, "contract"] = "SC2502"
    replay = ReplaySession(source, spec=ContractSpec(slippage_ticks=0))
    replay.place("buy", 1)
    replay.place("buy", 1, 100)
    replay.advance(2)
    assert not replay.account.positions
    assert replay.account.realized_pnl == 1000
    assert replay.account.fills[-1].price == 501
    assert replay.orders[-1]["状态"].startswith("已撤")


def test_bankrupt_account_can_reduce_risk_and_is_liquidated():
    replay = ReplaySession(
        bars((500, 1, 2)),
        PaperAccount(initial_cash=100_000, cash=100_000),
        ContractSpec(slippage_ticks=0, margin_rate=0.1),
    )
    replay.place("buy", 1)
    replay.advance()
    assert not replay.account.positions
    assert replay.account.cash < 0
    assert "模拟强平" in replay.account.fills[-1].note


def test_end_cancels_pending_and_disallows_new_exposure():
    replay = ReplaySession(bars())
    replay.place("buy", 1, 1)
    replay.advance(100)
    assert replay.finished
    assert replay.orders[0]["状态"] == "已撤：回放结束"
    with pytest.raises(ValueError, match="结束"):
        replay.place("buy", 1)


def test_random_period_uses_available_dates_and_respects_pool():
    source = pd.concat(
        [bars().assign(dt=lambda f: f.dt + pd.Timedelta(days=offset)) for offset in (0, 1, 4, 5)],
        ignore_index=True,
    )
    start, end = random_window(source, 3, random.Random(2))
    assert source.dt.min() <= start < end <= source.dt.max()
    assert source.loc[source.dt.between(start, end)].dt.dt.date.nunique() == 3
    with pytest.raises(ValueError):
        random_window(source, 5)


def test_cancelled_order_never_fills():
    replay = ReplaySession(bars())
    replay.place("buy", 1, 499)
    replay.cancel(1)
    replay.advance(3)
    assert not replay.account.fills


def test_data_range_deduplicates_and_excludes_future():
    source = pd.concat([bars(), bars()], ignore_index=True)
    result = prepare_bars(source, pd.Timestamp("2025-01-02 09:02"))
    assert len(result) == 3
    assert result.dt.max() == pd.Timestamp("2025-01-02 09:02")


def test_switch_chart_period_does_not_change_account_or_cursor():
    replay = ReplaySession(bars())
    replay.place("buy", 1)
    replay.advance(2)
    before = (replay.cursor, replay.account.cash, len(replay.account.fills))
    chart_bars(replay.bars.iloc[: replay.cursor + 1], 5)
    chart_bars(replay.bars.iloc[: replay.cursor + 1], 1)
    assert before == (replay.cursor, replay.account.cash, len(replay.account.fills))


def test_new_exposure_includes_slippage_loss_in_margin_check():
    replay = ReplaySession(
        bars(),
        PaperAccount(initial_cash=50_050, cash=50_050),
        ContractSpec(margin_rate=0.1, open_fee=0, slippage_ticks=1),
    )
    with pytest.raises(ValueError, match="可用资金不足"):
        replay.place("buy", 1)
    assert not replay.account.positions
    assert replay.account.cash == 50_050


def test_explicit_open_and_close_keep_long_and_short_independent():
    replay = ReplaySession(bars())
    replay.place("open_long", 2)
    replay.place("open_short", 1)
    assert [lot.side for lot in replay.account.positions] == [1, 1, -1]
    replay.place("close_long", 1)
    assert [lot.side for lot in replay.account.positions] == [1, -1]
    replay.place("close_short", 1)
    assert [lot.side for lot in replay.account.positions] == [1]
    assert [o["操作"] for o in replay.orders] == ["开多", "开空", "平多", "平空"]


@pytest.mark.parametrize("quantity", [0, 4, 100, 1.5, True])
def test_order_quantity_is_one_to_three(quantity):
    replay = ReplaySession(bars())
    with pytest.raises(ValueError, match="1–3"):
        replay.place("open_long", quantity)
    assert not replay.account.positions


def test_close_cannot_reverse_or_consume_other_direction():
    replay = ReplaySession(bars())
    replay.place("open_long", 1)
    with pytest.raises(ValueError, match="可平持仓不足"):
        replay.place("close_long", 2)
    with pytest.raises(ValueError, match="可平持仓不足"):
        replay.place("close_short", 1)
    assert len(replay.account.positions) == 1


def test_pending_close_reserves_position_and_never_reopens():
    replay = ReplaySession(bars())
    replay.place("open_long", 1)
    replay.place("close_long", 1, 501)
    with pytest.raises(ValueError, match="可平持仓不足"):
        replay.place("close_long", 1)
    # Even if a separate liquidation removes the lot, a stale close must not open a short.
    replay.flatten()
    replay.advance(3)
    assert not replay.account.positions
    assert replay.orders[-1]["状态"].startswith("废单")


def test_flatten_closes_both_sides_when_net_position_is_zero():
    replay = ReplaySession(bars())
    replay.place("open_long", 3)
    replay.place("open_short", 3)
    assert replay.account.net_position() == 0
    assert len(replay.account.positions) == 6
    replay.flatten()
    assert not replay.account.positions


def test_final_bar_allows_market_close_only():
    replay = ReplaySession(bars())
    replay.place("open_short", 1)
    replay.advance(100)
    with pytest.raises(ValueError, match="结束"):
        replay.place("close_short", 1, 500)
    replay.place("close_short", 1)
    assert not replay.account.positions


@pytest.mark.parametrize("period", [1, 5, 15, 30, 60])
def test_next_candle_keeps_closed_history_unchanged(period):
    source = bars(tuple(500 + i for i in range(145)))
    replay = ReplaySession(source)
    replay.advance_candles(period)
    previous = chart_bars(source.iloc[: replay.cursor + 1], period)
    assert replay.candle_complete(period)
    for _ in range(2):
        replay.advance_candles(period)
        current = chart_bars(source.iloc[: replay.cursor + 1], period)
        pd.testing.assert_frame_equal(previous, current.iloc[: len(previous)])
        assert len(current) == len(previous) + 1
        previous = current
        if replay.finished:
            break


def test_five_minute_next_finishes_current_then_adds_one():
    replay = ReplaySession(bars(tuple(range(500, 520))))
    replay.advance_candles(5)
    assert replay.bar["dt"] == pd.Timestamp("2025-01-02 09:04")
    replay.advance_candles(5)
    assert replay.bar["dt"] == pd.Timestamp("2025-01-02 09:09")
    assert len(chart_bars(replay.bars.iloc[: replay.cursor + 1], 5)) == 2


def test_candle_step_matches_limits_during_intermediate_minutes():
    replay = ReplaySession(bars())
    replay.place("open_long", 1, 499)
    replay.advance_candles(5)
    assert replay.account.fills[0].timestamp == pd.Timestamp("2025-01-02 09:01")
    assert replay.account.fills[0].price == 498


def test_daily_uses_trading_day_and_does_not_split_night_session():
    source = bars((500, 501, 502, 503, 504, 505))
    source["dt"] = pd.to_datetime(
        [
            "2025-01-02 21:00",
            "2025-01-02 21:01",
            "2025-01-03 00:00",
            "2025-01-03 09:00",
            "2025-01-03 15:00",
            "2025-01-06 09:00",
        ]
    )
    source["trading_day"] = pd.to_datetime(["2025-01-03"] * 5 + ["2025-01-06"])
    replay = ReplaySession(source)
    replay.advance_candles(1440)
    assert replay.cursor == 4
    daily = chart_bars(source.iloc[:5], 1440)
    assert len(daily) == 1 and daily.iloc[0].volume == 50
    assert daily.iloc[0].open == 500 and daily.iloc[0].close == 504
    replay.advance_candles(1440)
    current = chart_bars(source, 1440)
    pd.testing.assert_frame_equal(daily, current.iloc[:1])
    assert len(current) == 2


def test_gap_roll_and_mid_bucket_start_have_stable_endpoints():
    source = bars(tuple(range(500, 512)))
    source["dt"] = pd.date_range("2025-01-02 09:02", periods=12, freq="min")
    source.loc[5:, "dt"] += pd.Timedelta(minutes=15)
    source.loc[8:, "contract"] = "SC2502"
    replay = ReplaySession(source)
    while not replay.finished:
        replay.advance_candles(5)
        assert replay.candle_complete(5)
        previous = chart_bars(source.iloc[: replay.cursor + 1], 5)
        if not replay.finished:
            replay.advance_candles(5)
            current = chart_bars(source.iloc[: replay.cursor + 1], 5)
            pd.testing.assert_frame_equal(previous, current.iloc[: len(previous)])


@pytest.mark.parametrize(
    ("first", "first_close"),
    [
        ("2026-07-17 09:00", "2026-07-17 09:04"),
        ("2026-07-20 09:01", "2026-07-20 09:05"),
        ("2026-07-20 23:56", "2026-07-21 00:00"),
    ],
)
def test_five_minute_alignment_with_both_timestamp_conventions(first, first_close):
    source = bars(tuple(range(500, 515)))
    source["dt"] = pd.date_range(first, periods=15, freq="min")
    source["trading_day"] = pd.Timestamp(first_close).normalize()
    replay = ReplaySession(source)
    replay.advance_candles(5)
    assert replay.bar["dt"] == pd.Timestamp(first_close)
    replay.advance_candles(5, 2)
    assert replay.finished
    assert chart_bars(source, 5).volume.tolist() == [50, 50, 50]


def test_incremental_chart_matches_visible_prefix_after_switches_and_partial_candles():
    source = bars(tuple(range(500, 750)))
    source.loc[130:, "dt"] += pd.Timedelta(minutes=15)
    source.loc[152:, "contract"] = "SC2502"
    source.loc[171:, "dt"] += pd.Timedelta(days=1)
    source.loc[171:, "trading_day"] += pd.Timedelta(days=1)
    context = source.iloc[:122]
    replay = ReplaySession(source.iloc[122:])
    for step in (0, 1, 6, 2, 19, 4, 22, 100):
        replay.advance(step)
        visible = source.iloc[: len(context) + replay.cursor + 1]
        for period in PERIODS:
            expected = chart_bars(visible, period).tail(4).reset_index(drop=True)
            frame = replay.chart_frame(context, period, limit=4)
            pd.testing.assert_frame_equal(expected, frame)
            assert frame.close.iat[-1] == replay.bar.close
            assert frame.trading_day.iat[-1] == replay.bar.trading_day
            assert frame.dt.iat[-1] <= replay.bar["dt"]
    assert len(replay.chart_frame(context, 5, limit=10)) == 10
    assert len(replay.chart_frame(context, 5, limit=2)) == 2


def test_overnight_daily_candle_preserves_history_but_hides_unseen_prices():
    source = bars((500, 501, 502, 999))
    source["dt"] = pd.to_datetime(
        ["2025-01-03 21:00", "2025-01-04 00:00", "2025-01-06 09:00", "2025-01-06 09:01"]
    )
    source["trading_day"] = pd.Timestamp("2025-01-06")
    replay = ReplaySession(source.iloc[1:])
    context = source.iloc[:1]
    assert replay.chart_frame(context, 1440).high.iat[0] == 502
    replay.advance()
    frame = replay.chart_frame(context, 1440)
    assert len(frame) == 1
    assert frame.open.iat[0] == 500 and frame.high.iat[0] == 503
    assert frame.trading_day.iat[0] == pd.Timestamp("2025-01-06")
    assert frame.volume.iat[0] == 30


def test_daily_fast_forward_preserves_liquidation_before_recovery_and_all_marks():
    replay = ReplaySession(
        bars((500, 480, 1, 500, 510)),
        PaperAccount(initial_cash=100_000, cash=100_000),
        ContractSpec(slippage_ticks=0, margin_rate=0.1),
    )
    replay.place("open_long", 1)
    replay.advance_candles(1440, 10)
    assert not replay.account.positions
    assert replay.account.fills[-1].timestamp == pd.Timestamp("2025-01-02 09:02")
    assert [point["时间"] for point in replay.equity_curve] == list(replay.bars.dt)
    assert replay.equity_curve[-1]["权益"] == replay.equity_curve[2]["权益"]


def test_sc_price_noise_does_not_prevent_limit_at_displayed_low():
    source = bars((501, 500, 500))
    source["low"] = [500.0, 499.00002, 499.0]
    replay = ReplaySession(prepare_bars(source))
    replay.place("open_long", 1, limit=499.0)
    replay.advance()
    assert replay.account.fills[0].price == pytest.approx(499)


def test_random_trading_window_includes_prior_night_and_excludes_incomplete_days():
    first = pd.Timestamp("2026-07-20")
    day = pd.DatetimeIndex([])
    for start, duration in (("09:01", 75), ("10:31", 60), ("13:31", 90)):
        day = day.append(pd.date_range(f"2026-07-20 {start}", periods=duration, freq="min"))
    previous_night = pd.to_datetime(["2026-07-17 21:00", "2026-07-18 02:29"])
    complete = pd.DataFrame({"dt": previous_night.append(day), "trading_day": first})
    incomplete = pd.DataFrame(
        {"dt": [pd.Timestamp("2026-07-21 09:01")], "trading_day": first + pd.Timedelta(days=1)}
    )
    later = pd.DataFrame(
        {"dt": day + pd.Timedelta(days=2), "trading_day": first + pd.Timedelta(days=2)}
    )
    window = random_trading_window(pd.concat([complete, incomplete]), 1, random.Random(2))
    assert window == (previous_night[0], day[-1])
    assert random_trading_window(later, 1)[0] == later.dt.iat[0]
    with pytest.raises(ValueError, match="完整日盘"):
        random_trading_window(pd.concat([complete, incomplete, later]), 2)
