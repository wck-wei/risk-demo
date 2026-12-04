"""Point-in-time data paths used by the feature gateway and training replay."""
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from threading import Lock

from .contracts import matches_type


def utc(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value)
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise ValueError("时间必须包含时区")
    return value.astimezone(timezone.utc)


@dataclass(frozen=True)
class OrderEvent:
    event_id: str
    amount: float
    occurred_at: datetime
    available_at: datetime


class OrderEvents:
    def __init__(self, customers, fixtures):
        self.customers = customers
        self._events = {}
        self._lock = Lock()
        for customer, events in fixtures.items():
            for entry in events:
                self.report(customer, **entry)

    def report(self, customer, event_id, amount, occurred_at, available_at=None):
        if (not isinstance(customer, str) or customer not in self.customers
                or not isinstance(event_id, str) or not event_id.strip()):
            raise ValueError("订单上报需要已知客户和事件编号")
        if not matches_type(amount, "number") or amount <= 0:
            raise ValueError("订单上报金额必须为有限正数")
        occurred = utc(occurred_at)
        available = utc(available_at) if available_at is not None else occurred
        if available < occurred:
            raise ValueError("事件可用时间早于发生时间")
        event = OrderEvent(event_id, amount, occurred, available)
        with self._lock:
            bucket = self._events.setdefault(customer, {})
            if bucket.setdefault(event_id, event) != event:
                raise ValueError("订单事件已存在且内容不一致")

    def window(self, customer, as_of, days):
        if customer not in self.customers:
            return None, []
        with self._lock:
            items = tuple(self._events.get(customer, {}).values())
        rows, amounts = [], []
        for event in sorted(items, key=lambda item: (item.occurred_at, item.event_id)):
            elapsed = as_of - event.occurred_at
            if elapsed <= timedelta(0):
                status = "AT_OR_AFTER_CUTOFF"
            elif elapsed > timedelta(days=days):
                status = "OUTSIDE_WINDOW"
            elif event.available_at > as_of:
                status = "NOT_YET_AVAILABLE"
            else:
                status = "INCLUDED"
                amounts.append(Decimal(str(event.amount)))
            rows.append(dict(event_id=event.event_id, amount=event.amount,
                             occurred_at=event.occurred_at.isoformat(),
                             available_at=event.available_at.isoformat(), status=status))
        return float(sum(amounts)), rows


@dataclass(frozen=True)
class Snapshot:
    batch: str
    customer_id: str
    feature_version: str
    effective_at: datetime
    available_at: datetime
    paid: float
    due: float
    bill_count: int | None = None

    @property
    def value(self):
        return round(float(Decimal(str(self.paid)) / Decimal(str(self.due))), 6)


class FeatureWarehouse:
    """Stage daily facts, validate and materialize snapshots keyed by version."""

    def __init__(self, facts):
        self._rows = {}
        self._published = {}
        self._lock = Lock()
        for row in facts:
            fields = {key: value for key, value in row.items() if key != "published_at"}
            self.stage_bills(**fields)
            if row.get("published_at") is not None:
                self.publish(row["batch"], row["customer_id"], row["published_at"])

    def stage_bills(self, batch, customer_id, feature_version, effective_at, available_at, bills):
        effective = utc(effective_at)
        unique = {}
        for bill in bills:
            bill_id = bill["bill_id"]
            if not isinstance(bill_id, str) or not bill_id.strip():
                raise ValueError("账单编号无效")
            if unique.setdefault(bill_id, bill) != bill:
                raise ValueError("同批次账单记录冲突")
        included = []
        for bill in unique.values():
            due_at, recorded_at = utc(bill["due_at"]), utc(bill["recorded_at"])
            if bill["status"] not in {"POSTED", "VOID"}:
                raise ValueError("账单状态无效")
            if (bill["status"] == "POSTED" and recorded_at <= effective
                    and timedelta(0) < effective - due_at <= timedelta(days=30)):
                if (not matches_type(bill["due"], "number") or not matches_type(bill["paid"], "number")
                        or bill["due"] <= 0 or not 0 <= bill["paid"] <= bill["due"]):
                    raise ValueError("数仓账单金额无效")
                included.append(bill)
        paid, due = (float(sum(Decimal(str(bill[key])) for bill in included)) for key in ("paid", "due"))
        return self.stage(batch, customer_id, feature_version, effective, available_at, paid, due,
                          bill_count=len(included))

    def stage(self, batch, customer_id, feature_version, effective_at, available_at, paid, due, *, bill_count=None):
        effective, available = utc(effective_at), utc(available_at)
        if (not all(isinstance(value, str) and value.strip()
                    for value in (batch, customer_id, feature_version))
                or not matches_type(paid, "number") or not matches_type(due, "number")
                or due <= 0 or not 0 <= paid <= due or effective > available):
            raise ValueError("仓库账单事实无效")
        snapshot = Snapshot(batch, customer_id, feature_version, effective, available, paid, due, bill_count)
        with self._lock:
            key = (batch, customer_id)
            if self._rows.setdefault(key, snapshot) != snapshot:
                raise ValueError("同批次同客户的事实不一致")
        return snapshot

    def publish(self, batch, customer_id, published_at):
        published_at = utc(published_at)
        key = (batch, customer_id)
        with self._lock:
            if key not in self._rows or published_at < self._rows[key].available_at:
                raise ValueError("数仓批次尚不可用")
            if self._published.setdefault(key, published_at) != published_at:
                raise ValueError("批次已发布")

    def read(self, customer_id, version, as_of, *, online=True):
        with self._lock:
            candidates = []
            for key, row in self._rows.items():
                published = self._published.get(key)
                if row.customer_id != customer_id or row.feature_version != version or row.available_at > as_of:
                    continue
                if not online or (published is not None and published <= as_of):
                    candidates.append((row, published))
        return max(candidates, key=lambda item: (item[0].effective_at, item[0].available_at, item[0].batch),
                   default=(None, None))
