from datetime import date, datetime

import pytest

from auto_oil.paper_trading import ContractSpec, PaperAccount


NOW = datetime(2026, 8, 14, 10, 0)
DAY = date(2026, 8, 14)


def test_open_and_close_today_include_slippage_and_close_today_fee() -> None:
    spec = ContractSpec(margin_rate=0.1, slippage_ticks=1)
    account = PaperAccount()
    account.execute_market("buy", 2, 500, NOW, DAY, "SC2609", spec)
    assert account.net_position() == 2
    assert account.total_fees == 80
    assert account.positions[0].open_price == 500.1
    account.execute_market("sell", 2, 501, NOW, DAY, "SC2609", spec)
    assert account.net_position() == 0
    assert account.realized_pnl == pytest.approx(1600)
    assert account.total_fees == 560
    assert account.cash == pytest.approx(1_001_040)


def test_close_yesterday_uses_regular_close_fee() -> None:
    spec = ContractSpec(slippage_ticks=0)
    account = PaperAccount()
    account.execute_market("buy", 1, 500, NOW, date(2026, 8, 13), "SC2609", spec)
    account.execute_market("sell", 1, 501, NOW, DAY, "SC2609", spec)
    assert account.total_fees == 80
    assert account.cash == pytest.approx(1_000_920)


def test_rejects_order_when_margin_is_insufficient_without_mutation() -> None:
    spec = ContractSpec(margin_rate=0.2, slippage_ticks=0)
    account = PaperAccount(initial_cash=50_000, cash=50_000)
    with pytest.raises(ValueError, match="可用资金不足"):
        account.execute_market("buy", 1, 500, NOW, DAY, "SC2609", spec)
    assert account.cash == 50_000
    assert account.positions == []
    assert account.fills == []
