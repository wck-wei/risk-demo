from unittest import TestCase

from risk_demo.contracts import Fault
from risk_demo.feature_data import utc
from risk_demo.risk import RiskService
from risk_demo.training import training_example

from test_risk_demo import components, events, sample


BEFORE = "2026-06-01T10:00:00Z"
AFTER = "2026-06-01T10:30:00Z"
CUSTOMER = "CUST1001"


class FeatureDataTests(TestCase):
    def setUp(self):
        self.service = RiskService()

    def report_late(self):
        for _ in range(2):
            self.service.feature_service.report_order(CUSTOMER, "LATE", 9000,
                                                     "2026-05-30T10:00:00Z", "2026-06-01T10:15:00Z")

    def test_f01_event_and_arrival_time_and_empty_windows(self):
        self.report_late()
        before, rows = self.service.feature_service.orders.window(CUSTOMER, utc(BEFORE), 7)
        after, _ = self.service.feature_service.orders.window(CUSTOMER, utc(AFTER), 7)
        self.assertEqual((before, after), (6200, 15200))
        self.assertEqual([row["status"] for row in rows if row["event_id"] == "LATE"], ["NOT_YET_AVAILABLE"])
        self.assertEqual(self.service.feature_service.orders.window("CUST3003", utc(BEFORE), 7), (0, []))
        self.assertEqual(self.service.feature_service.orders.window("unknown", utc(BEFORE), 7), (None, []))
        with self.assertRaisesRegex(ValueError, "早于"):
            self.service.feature_service.report_order(CUSTOMER, "INVALID", 1, AFTER, BEFORE)
        self.assertEqual(self.service.decide(sample("order", request_time=BEFORE))["decision"], "ALLOW")
        self.assertEqual(self.service.decide(sample("order", request_time=AFTER))["decision"], "CHALLENGE")

    def test_f02_warehouse_publication_gates_visibility(self):
        store = self.service.feature_service.warehouse
        offline, _ = store.read(CUSTOMER, "FS_V1.0", utc(BEFORE), online=False)
        online, _ = store.read(CUSTOMER, "FS_V1.0", utc(BEFORE))
        self.assertEqual((offline.batch, offline.value, online.batch, online.value), ("B0601", .6, "B0531", .85))
        active, publication = store.read(CUSTOMER, "FS_V1.0", utc(AFTER))
        self.assertEqual((active.batch, active.value, publication), ("B0601", .6, utc("2026-06-01T10:20:00Z")))
        self.assertEqual((active.bill_count, active.paid, active.due), (2, 600, 1000))
        self.assertEqual(store.read(CUSTOMER, "wrong-version", utc(AFTER)), (None, None))
        bill = {"bill_id": "one", "due_at": "2026-05-31T00:00:00Z",
                "recorded_at": "2026-05-31T01:00:00Z", "status": "POSTED", "paid": 5, "due": 10}
        row = store.stage_bills("unique", CUSTOMER, "FS_V1.0", BEFORE, AFTER, [bill, bill])
        self.assertEqual((row.value, row.bill_count), (.5, 1))
        with self.assertRaisesRegex(ValueError, "记录冲突"):
            store.stage_bills("conflict", CUSTOMER, "FS_V1.0", BEFORE, AFTER, [bill, {**bill, "paid": 6}])
        with self.assertRaisesRegex(ValueError, "事实无效"):
            store.stage("bad", CUSTOMER, "FS_V1.0", BEFORE, AFTER, 15, 10)
        store.stage("older-correction", CUSTOMER, "FS_V1.0", "2026-05-31T04:00:00Z", AFTER, 9, 10)
        with self.assertRaisesRegex(ValueError, "尚不可用"):
            store.publish("older-correction", CUSTOMER, BEFORE)
        store.publish("older-correction", CUSTOMER, AFTER)
        self.assertEqual(store.read(CUSTOMER, "FS_V1.0", utc(AFTER))[0].batch, "B0601")

    def test_f03_model_and_degradation_use_actual_serving_data(self):
        for when, value, batch in [(BEFORE, .85, "B0531"), (AFTER, .6, "B0601")]:
            result = self.service.decide(sample("order", request_time=when))
            prediction = events(result, "model.predict")[0]
            self.assertEqual(prediction["inputs"]["repay_capacity_score"], value)
            meta = components(result)["features"]["feature_meta"]["repay_capacity_score"]
            self.assertEqual(meta["batch"], batch)
            self.assertFalse(meta["missing"])
        stale = self.service.decide(sample("order", request_time="2026-06-03T12:00:00Z"))
        self.assertEqual(events(stale, "model.predict")[0]["inputs"]["repay_capacity_score"], .5)
        meta = components(stale)["features"]["feature_meta"]["repay_capacity_score"]
        self.assertEqual((meta["missing_reason"], meta["defaulted"]), ("STALE", True))
        blocked = self.service.decide(sample("order"), fault=Fault("missing-always", "available_credit"))
        self.assertEqual(blocked["decision"], "CHALLENGE")
        self.assertFalse(events(blocked, "model.predict"))

    def test_f04_training_replay_uses_observation_and_label_cutoffs(self):
        self.report_late()
        label_time = "2026-07-02T10:00:00Z"
        pending = training_example(self.service, CUSTOMER, BEFORE, AFTER, 1, label_time)
        ready = training_example(self.service, CUSTOMER, BEFORE, "2026-07-03T00:00:00Z", 1, label_time)
        self.assertEqual((pending["status"], pending["label"]), ("LABEL_PENDING", None))
        self.assertEqual((ready["status"], ready["label"]), ("READY", 1))
        self.assertEqual(pending["features"], ready["features"])
        self.assertEqual(ready["features"], {"order_amt_7d": 6200, "repay_capacity_score": .85})
