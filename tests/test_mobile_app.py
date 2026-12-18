"""Mobile replay integration tests using the actual Streamlit component transport."""

import json
from pathlib import Path
from uuid import uuid4

import pytest
from streamlit.proto.WidgetStates_pb2 import WidgetStates
from streamlit.testing.v1 import AppTest


APP = Path(__file__).resolve().parents[1] / "streamlit_app.py"


class MobileClient:
    def __init__(self):
        self.app = AppTest.from_file(str(APP), default_timeout=30).run()
        self.read()

    def read(self):
        assert not self.app.exception
        (component,) = self.app.get("component_instance")
        self.widget = component.proto.id
        self.args = json.loads(component.proto.json_args)
        self.state = self.args["state"]

    def event(self, action, **params):
        return {
            "id": uuid4().hex,
            "session": self.args["session_id"],
            "version": self.args["version"],
            "cursor": self.state["cursor"],
            "action": action,
            **params,
        }

    def submit(self, event):
        # Streamlit v1 custom components don't expose a typed AppTest widget.
        # Supply the same JSON widget value as streamlit:setComponentValue.
        widgets = WidgetStates()
        widgets.widgets.add(id=self.widget, json_value=json.dumps(event))
        self.app._run(widget_state=widgets)
        self.read()

    def send(self, action, **params):
        event = self.event(action, **params)
        self.submit(event)
        assert self.state["ack"] == event["id"]
        assert not self.state.get("error"), self.state["error"]

    def reject(self, event):
        self.submit(event)
        assert self.state["ack"] == event["id"]
        assert self.state["error"]


@pytest.fixture
def client():
    mobile = MobileClient()
    # Use a known mid-candle start so the first click has to finish a partial bar.
    config = dict(
        mobile.state["config"],
        mode="manual",
        start="2025-01-06",
        end="2025-01-06",
        start_time="09:02",
        end_time="10:06",
        cash=1_000_000,
        margin=16,
        slip=1,
        open=20,
        close=20,
        today=0,
    )
    mobile.send("settings", config=config)
    assert mobile.state["time"] == "2025-01-06 09:02"
    assert mobile.state["config"]["end_time"] == "10:06"
    return mobile


def test_candle_updates_match_full_snapshot_at_every_step(client):
    assert client.args["period"] == 5
    initial = client.args["rows"]
    assert initial[-1]["t"] == "2025-01-06 09:00"
    prior_version = client.args["version"]
    client.send("next")
    assert client.state["time"] == "2025-01-06 09:04"
    assert client.args["base"] == prior_version
    (closed,) = client.args["rows"]
    assert closed["t"] == initial[-1]["t"]
    assert closed["v"] >= initial[-1]["v"]
    assert closed["c"] == client.state["price"]
    prior_version = client.args["version"]
    client.send("next")
    assert client.state["time"] == "2025-01-06 09:09"
    assert client.args["base"] == prior_version
    unchanged, new = client.args["rows"]
    assert unchanged == closed
    assert new["t"] == "2025-01-06 09:05"
    assert new["c"] == client.state["price"]
    reconstructed = (initial[:-1] + [closed, new])[-client.args["size"] :]
    client.send("sync")
    assert client.args["base"] is None
    assert client.args["rows"] == reconstructed
    client.send("fast")
    assert client.state["time"] == "2025-01-06 09:59"
    client.send("fast")
    assert client.state["time"] == "2025-01-06 10:06"
    assert client.state["finished"]


def test_order_ack_retries_stale_cursor_and_new_sessions(client):
    opening = client.event("open_long", qty=3, limit=None)
    client.submit(opening)
    assert client.state["ack"] == opening["id"]
    assert client.state["long"] == 3
    assert client.state["net_pnl"] == pytest.approx(-360)
    assert client.args["rows"] == []  # A fill only changes account data and markers.
    client.submit(opening)
    assert len(client.state["fills"]) == 1
    client.send("open_short", qty=2, limit=None)
    client.submit(opening)
    assert (client.state["long"], client.state["short"]) == (3, 2)
    assert len(client.state["fills"]) == 2
    delayed = client.event("close_long", qty=1, limit=None)
    client.send("next")
    client.reject(delayed)
    assert (client.state["long"], client.state["short"]) == (3, 2)
    client.send("close_long", qty=3, limit=None)
    client.send("close_short", qty=2, limit=None)
    assert not client.state["positions"]
    assert client.state["net_pnl"] == pytest.approx(client.state["equity"] - 1_000_000)
    client.send("records")
    curve = client.state["curve"]
    assert curve[-1] == [client.state["time"], pytest.approx(client.state["equity"])]
    assert len(curve) == client.state["cursor"] + 1
    old_range = client.state["range"]
    client.send("restart")
    assert client.state["range"] == old_range
    assert client.state["cursor"] == 0
    assert client.args["session_id"] != opening["session"]
    assert not client.state["orders"] and not client.state["fills"]
    stale = client.event("open_long", session=opening["session"], qty=3, limit=None)
    client.reject(stale)
    assert not client.state["positions"] and not client.state["orders"]


def test_invalid_quantity_and_price_never_create_orders(client):
    client.reject(client.event("open_long", qty=4, limit=None))
    client.reject(client.event("open_short", qty=1, limit=575.23))
    assert not client.state["orders"] and not client.state["positions"]


def test_end_labelled_session_closes_and_exports_consistent_equity(client):
    config = dict(
        client.state["config"],
        mode="manual",
        start="2026-12-18",
        end="2026-12-18",
        start_time="09:01",
        end_time="15:00",
    )
    client.send("settings", config=config)
    client.send("next")
    assert client.state["time"] == "2026-12-18 09:05"
    closed = client.args["rows"][-1]
    for _ in range(4):
        client.send("next")
        assert client.args["rows"][0] == closed
        closed = client.args["rows"][-1]
    client.send("open_long", qty=1)
    client.send("period", period=1440)
    client.send("next")
    assert client.state["finished"] and client.state["long"] == 1
    client.send("close_long", qty=1)
    client.send("records")
    assert client.state["long"] == 0
    assert client.state["equity"] == client.state["curve"][-1][1]
    assert client.state["net_pnl"] == 780.00


def test_periods_pending_closes_and_cancellations(client):
    client.send("open_long", qty=2, limit=None)
    client.send("close_long", qty=2, limit=900.0)
    assert client.state["pending_count"] == 1
    assert client.state["close_long"] == 0
    assert client.state["long"] == 2
    order_id = client.state["orders"][-1]["编号"]
    delayed = client.event("open_short", qty=1, limit=None)
    for period in (15, 30, 60, 1440, 1):
        client.send("period", period=period)
        assert client.args["period"] == period
        assert client.state["cursor"] == 0
        assert client.state["long"] == 2
        assert client.state["pending_count"] == 1
        assert client.args["base"] is None
        assert client.args["rows"][-1]["c"] == client.state["price"]
        if period == 1440:
            assert client.args["rows"][-1]["d"] == "2025-01-06"
    client.reject(delayed)  # Same cursor, obsolete period.
    assert client.state["short"] == 0
    client.send("cancel", order_id=order_id)
    assert client.state["close_long"] == 2
    client.send("open_long", qty=1, limit=100.0)
    client.send("open_short", qty=1, limit=900.0)
    assert client.state["pending_count"] == 2
    client.send("cancel_all")
    assert client.state["pending_count"] == 0
    assert all(order["状态"] != "待成交" for order in client.state["orders"])
    client.send("flatten")
    assert not client.state["positions"]
    client.send("next")
    assert client.state["cursor"] == 1
    client.send("tick")
    assert client.state["cursor"] == 2


def test_failed_reset_retains_account_and_scoped_random_clears_it(client):
    client.send("open_long", qty=1, limit=None)
    session = client.args["session_id"]
    config = client.state["config"]
    bad = dict(config, mode="manual", end_time="09:01")
    client.reject(client.event("settings", config=bad))
    assert client.args["session_id"] == session
    assert client.state["long"] == 1
    assert client.state["config"] == config
    # Only one five-day window fits. Monday's trading day starts on Friday night.
    scoped = dict(config, mode="random", scope="range", days=5, end="2025-01-10")
    client.send("settings", config=scoped)
    assert client.args["session_id"] != session
    assert not client.state["orders"] and not client.state["positions"]
    assert client.state["time"] == "2025-01-03 21:00"
    assert client.state["range"].endswith("2025-01-10 14:59")
    session = client.args["session_id"]
    client.send("random")
    assert client.args["session_id"] != session
    assert client.state["time"] == "2025-01-03 21:00"
    assert client.state["range"].endswith("2025-01-10 14:59")
