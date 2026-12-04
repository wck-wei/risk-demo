"""Build a teaching sample with features and label evaluated at separate cutoffs."""
from .contracts import EngineRequest, Fault, Trace
from .feature_data import utc
from .features import FeatureSession


def training_example(service, customer_id, observed_at, dataset_cutoff, label, label_available_at):
    observation, cutoff, label_time = map(utc, (observed_at, dataset_cutoff, label_available_at))
    if cutoff < observation or label_time < observation or type(label) is not int or label not in (0, 1):
        raise ValueError("观察时间、标签或样本截止时间无效")
    query = EngineRequest("TRAINING-DEMO", "ORDER_LOAN", {}, {"customer_id": customer_id}, observation, 100)
    session = FeatureSession(service.feature_service, query, "ORDER_FS_V1", Trace(query.trace_id, 100), Fault())
    names = ("order_amt_7d", "repay_capacity_score")
    snapshot = session.fetch(names, consumer="training_replay")
    ready = label_time <= cutoff
    complete = not snapshot.missing_features
    return dict(observed_at=observation.isoformat(), dataset_cutoff=cutoff.isoformat(),
                label_available_at=label_time.isoformat(), label=label if ready else None,
                status="LABEL_PENDING" if not ready else ("READY" if complete else "FEATURE_GAP"),
                features=snapshot.feature_values, feature_meta=snapshot.feature_meta,
                feature_version=snapshot.feature_version)
