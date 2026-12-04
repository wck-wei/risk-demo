from collections import defaultdict
from datetime import timedelta

from .contracts import Fault, FeatureRequest, FeatureResult, matches_type
from .feature_data import FeatureWarehouse, OrderEvents


class FeatureService:
    """Route a batch using the published catalog and combine provider results."""

    def __init__(self, metadata, fixtures):
        self.metadata = metadata
        self.fixtures = fixtures
        self.orders = OrderEvents(fixtures["customer"], fixtures["order_events"])
        self.warehouse = FeatureWarehouse(fixtures["warehouse_bills"])

    def report_order(self, customer_id, event_id, amount, occurred_at, available_at=None):
        self.orders.report(customer_id, event_id, amount, occurred_at, available_at)

    def _read(self, request, name, spec, source, route, version, ttl):
        entity = request.entity_keys.get(source["entity_key"])
        if route == "OUTER_API":
            value, rows = self.orders.window(entity, request.as_of, spec["window_days"])
            return value, request.as_of, {"included_events": sum(row["status"] == "INCLUDED" for row in rows)}
        if spec["source"] == "repay_daily":
            row, published = self.warehouse.read(entity, version, request.as_of)
            if row is None:
                return None, None, {}
            return row.value, row.effective_at, {"batch": row.batch, "warehouse_available_at": row.available_at.isoformat(),
                                                "published_at": published.isoformat(), "bill_count": row.bill_count}
        if spec["source"] == "request":
            return request.request_features.get(name), request.as_of, {}
        calculated = request.as_of - timedelta(seconds=min(60, ttl)) if route == "TABLE" else request.as_of
        return self.fixtures[spec["source"]].get(entity, {}).get(name), calculated, {}

    def batch_get(self, request: FeatureRequest, fault: Fault, *, retry=False) -> FeatureResult:
        config = self.metadata.definitions(request.feature_set_id)
        version = "FS_INCOMPATIBLE" if fault.kind == "version" else config["version"]
        ttl = config["ttl"]
        latency = config["latency_ms"]
        timed_out = fault.kind == "feature-timeout" or request.timeout_ms < latency
        values, meta = {}, {}
        groups = defaultdict(list)
        for name in request.feature_names:
            spec = config["features"][name]
            source = self.metadata.source(spec["source"])
            groups[source["domain"], source["route"]].append((name, spec, source))
        for (domain, route), definitions in groups.items():
            for name, spec, source in definitions:
                field_ttl = spec.get("ttl", ttl)
                forced_missing = fault.feature == name and (
                    fault.kind == "missing-always" or (fault.kind == "missing-once" and not retry)
                )
                calculated, lineage = None, {}
                reason = None
                if timed_out:
                    reason = "TIMEOUT"
                elif forced_missing:
                    reason = "NOT_FOUND"
                elif fault.kind == "stale" and fault.feature == name:
                    reason = "STALE"
                    calculated = request.as_of - timedelta(seconds=field_ttl + 1)
                else:
                    value, calculated, lineage = self._read(request, name, spec, source, route, config["version"], field_ttl)
                    if value is None:
                        reason = "NOT_FOUND"
                    elif not matches_type(value, spec["type"]):
                        reason = "INVALID_TYPE"
                    elif request.as_of - calculated > timedelta(seconds=field_ttl):
                        reason = "STALE"
                    else:
                        values[name] = value
                meta[name] = dict(source=spec["source"], calculated_at=calculated.isoformat() if calculated else None,
                                  version=version, missing=reason is not None, missing_reason=reason,
                                  required=request.required_flags[name], defaulted=False,
                                  domain=domain, route=route, source_label=source["label"],
                                  metadata_release=self.metadata.release, ttl=field_ttl, **lineage)
                if "window_days" in spec:
                    meta[name]["window_days"] = spec["window_days"]
        return FeatureResult(values, meta, [name for name in request.feature_names if name not in values],
                             version, ttl, request.timeout_ms if timed_out else latency,
                             "TIMEOUT" if timed_out else "OK")


class FeatureSession:
    """Collect gateway calls and their point-in-time feature snapshot for one request."""

    def __init__(self, service, request, feature_set_id, trace, fault):
        self.service = service
        self.request = request
        self.feature_set_id = feature_set_id
        self.trace = trace
        self.fault = fault
        self.config = service.metadata.definitions(feature_set_id)
        self.snapshot = FeatureResult({}, {}, [], self.config["version"], self.config["ttl"], 0, "OK")
        self.reasons = []

    def fetch(self, names, *, consumer, retry=False):
        specs = self.config["features"]
        request = self.request
        feature_request = FeatureRequest(
            request.trace_id, request.scene, request.entity_keys, self.feature_set_id, tuple(names),
            {name: specs[name]["critical"] for name in names}, request.as_of, self.trace.remaining,
            {name: request.business_context[name] for name in names
             if specs[name]["source"] == "request" and name in request.business_context},
        )
        result = self.service.batch_get(feature_request, self.fault, retry=retry)
        defaulted = []
        for name in result.missing_features:
            if not specs[name]["critical"] and result.status != "TIMEOUT":
                result.feature_values[name] = specs[name]["default"]
                result.feature_meta[name].update(defaulted=True, default_source="feature_config")
                defaulted.append(name)
        if defaulted:
            self.reasons.append("FEATURE_MISSING")
        routes = {meta["domain"]: meta["route"] for meta in result.feature_meta.values()}
        self.trace.add("feature.retry" if retry else "feature.batch_get", result.latency_ms,
                       consumer=consumer, status=result.status, names=list(names),
                       missing_features=result.missing_features, defaulted=defaulted, routes=routes,
                       feature_version=result.feature_version, metadata_release=self.service.metadata.release)
        snapshot = self.snapshot
        for name in names:
            snapshot.feature_values.pop(name, None)
        snapshot.feature_values.update(result.feature_values)
        snapshot.feature_meta.update(result.feature_meta)
        snapshot.missing_features = [name for name, entry in snapshot.feature_meta.items() if entry["missing"]]
        snapshot.feature_version = result.feature_version
        snapshot.latency_ms += result.latency_ms
        snapshot.status = result.status
        return result
