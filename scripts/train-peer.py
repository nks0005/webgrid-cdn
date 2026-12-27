#!/usr/bin/env python3
"""Train decision-time peer outcome models. Does not change live assignment."""

from __future__ import annotations

import json
import math
import os
from pathlib import Path

import lightgbm as lgb
import numpy as np
import xgboost as xgb
from sklearn.ensemble import RandomForestClassifier, RandomForestRegressor
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression, Ridge
from sklearn.metrics import (
    average_precision_score,
    brier_score_loss,
    log_loss,
    mean_absolute_error,
)
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

ROOT = Path(__file__).resolve().parents[1]
TRAIN_PATH = Path(os.environ.get("WEBGRID_TRAIN", ROOT / ".webgrid/collect-random.jsonl"))
GROUPS_PATH = Path(os.environ.get("WEBGRID_GROUPS", ROOT / ".webgrid/collect-random-groups.json"))
REPORT_PATH = Path(os.environ.get("WEBGRID_REPORT", ROOT / ".webgrid/train-peer-report.json"))

LEAK_KEYS = {"sessionId", "objectId", "selected", "final", "withinBudget", "requestId"}


def hist_features(prefix: str, history: dict | None) -> dict[str, float | None]:
    if not history:
        return {
            f"{prefix}_samples": None,
            f"{prefix}_successes": None,
            f"{prefix}_last_ok": None,
            f"{prefix}_age_ms": None,
            f"{prefix}_success_ms_last": None,
            f"{prefix}_success_ms_mean": None,
            f"{prefix}_fail_ms_last": None,
            f"{prefix}_bps_last": None,
            f"{prefix}_bps_mean": None,
        }
    last_ok = history.get("lastOk")
    return {
        f"{prefix}_samples": history.get("samples"),
        f"{prefix}_successes": history.get("successes"),
        f"{prefix}_last_ok": None if last_ok is None else float(bool(last_ok)),
        f"{prefix}_age_ms": history.get("ageMs"),
        f"{prefix}_success_ms_last": (history.get("successMs") or {}).get("last"),
        f"{prefix}_success_ms_mean": (history.get("successMs") or {}).get("mean"),
        f"{prefix}_fail_ms_last": (history.get("failureMs") or {}).get("last"),
        f"{prefix}_bps_last": (history.get("bytesPerSecond") or {}).get("last"),
        f"{prefix}_bps_mean": (history.get("bytesPerSecond") or {}).get("mean"),
    }


def flatten(row: dict) -> dict[str, float | None]:
    features = row["features"]
    selected = {
        "freeSlots": features.get("freeSlots"),
        "active": features.get("active"),
        "reserved": features.get("reserved"),
        "maxUploadSlots": features.get("maxUploadSlots"),
        "heartbeatAgeMs": features.get("heartbeatAgeMs"),
        "attempts": features.get("attempts"),
        "successes": features.get("successes"),
        "upload": features.get("upload"),
        "pair": features.get("pair"),
    }
    pair = selected["pair"]
    path = None if not pair else (pair.get("path") or {}).get("last")
    out = {
        "bytes": features.get("bytes"),
        "remainingMs": features.get("remainingMs"),
        "peerBudgetMs": features.get("peerBudgetMs"),
        "objectDemand": features.get("objectDemand"),
        "holderCount": features.get("holderCount"),
        "eligibleCount": features.get("eligibleCount"),
        "freeSlots": selected["freeSlots"],
        "active": selected["active"],
        "reserved": selected["reserved"],
        "maxUploadSlots": selected["maxUploadSlots"],
        "heartbeatAgeMs": selected["heartbeatAgeMs"],
        "attempts": selected["attempts"],
        "successes": selected["successes"],
        "pair_known": 0.0 if pair is None else 1.0,
        "pair_rtt_last": None if not pair else (pair.get("rttMs") or {}).get("last"),
        "pair_rtt_mean": None if not pair else (pair.get("rttMs") or {}).get("mean"),
        "pair_path_host": 1.0 if path == "host" else 0.0,
        "pair_path_prflx": 1.0 if path == "prflx" else 0.0,
        "pair_path_srflx": 1.0 if path == "srflx" else 0.0,
    }
    out.update(hist_features("upload", selected["upload"]))
    receiver = features.get("receiver") or {}
    out.update(hist_features("recv_cdn", receiver.get("cdn")))
    out.update(hist_features("recv_download", receiver.get("download")))
    return out


def load_rows() -> list[dict]:
    rows = []
    with TRAIN_PATH.open() as handle:
        for line in handle:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    for row in rows:
        leaked = LEAK_KEYS.intersection(row["features"])
        if leaked:
            raise SystemExit(f"feature leak: {sorted(leaked)}")
    return rows


def group_map() -> dict[str, int]:
    if not GROUPS_PATH.exists():
        return {}
    payload = json.loads(GROUPS_PATH.read_text())
    return {row["requestId"]: row["group"] for row in payload["rows"]}


def matrix(rows: list[dict], names: list[str]) -> np.ndarray:
    data = []
    for row in rows:
        flat = flatten(row)
        data.append([np.nan if flat[name] is None else float(flat[name]) for name in names])
    return np.asarray(data, dtype=float)


def safe_log_loss(y_true: np.ndarray, proba: np.ndarray) -> float | None:
    if len(np.unique(y_true)) < 2:
        return None
    clipped = np.clip(proba, 1e-6, 1 - 1e-6)
    return float(log_loss(y_true, clipped, labels=[0, 1]))


def classify_metrics(y_true: np.ndarray, proba: np.ndarray) -> dict:
    pred = (proba >= 0.5).astype(int)
    result = {
        "n": int(len(y_true)),
        "positiveRate": float(y_true.mean()) if len(y_true) else None,
        "accuracy": float((pred == y_true).mean()) if len(y_true) else None,
        "brier": float(brier_score_loss(y_true, proba)) if len(y_true) else None,
        "logLoss": safe_log_loss(y_true, proba),
        "prAuc": None,
    }
    if len(np.unique(y_true)) == 2 and y_true.min() == 0:
        result["prAuc"] = float(average_precision_score(y_true, proba))
    return result


def regress_metrics(y_true: np.ndarray, pred: np.ndarray) -> dict:
    if len(y_true) == 0:
        return {"n": 0, "mae": None, "p50Abs": None}
    abs_err = np.abs(pred - y_true)
    return {
        "n": int(len(y_true)),
        "mae": float(mean_absolute_error(y_true, pred)),
        "p50Abs": float(np.median(abs_err)),
    }


def constant_proba(rate: float, n: int) -> np.ndarray:
    return np.full(n, rate, dtype=float)


def main() -> None:
    rows = load_rows()
    groups = group_map()
    peer_rows = [
        row
        for row in rows
        if row["meta"]["choice"] == "peer"
        and row["labels"]["withinBudget"] is not None
        and (row["features"].get("eligibleCount") or 0) >= 2
    ]
    if not peer_rows:
        raise SystemExit("no multi-candidate peer rows with observed labels")

    peer_rows.sort(key=lambda row: row["meta"]["decidedAt"])

    if groups:
        ordered_groups = []
        for row in peer_rows:
            group = groups.get(row["meta"]["requestId"])
            if group is None:
                raise SystemExit(f"missing group for {row['meta']['requestId']}")
            if group not in ordered_groups:
                ordered_groups.append(group)
        split_at = max(1, math.floor(len(ordered_groups) * 0.7))
        if split_at >= len(ordered_groups):
            split_at = len(ordered_groups) - 1
        train_groups = set(ordered_groups[:split_at])
        test_groups = set(ordered_groups[split_at:])
        train_rows = [row for row in peer_rows if groups[row["meta"]["requestId"]] in train_groups]
        test_rows = [row for row in peer_rows if groups[row["meta"]["requestId"]] in test_groups]
        split = {
            "kind": "group",
            "trainGroups": sorted(train_groups),
            "testGroups": sorted(test_groups),
        }
    else:
        split_at = max(1, math.floor(len(peer_rows) * 0.7))
        if split_at >= len(peer_rows):
            split_at = len(peer_rows) - 1
        train_rows = peer_rows[:split_at]
        test_rows = peer_rows[split_at:]
        split = {"kind": "time", "train": len(train_rows), "test": len(test_rows)}

    names = list(flatten(train_rows[0]).keys())
    observed = {
        name
        for row in train_rows
        for name, value in flatten(row).items()
        if value is not None
    }
    names = [name for name in names if name in observed]

    x_train = matrix(train_rows, names)
    x_test = matrix(test_rows, names)
    y_train = np.asarray([int(bool(row["labels"]["withinBudget"])) for row in train_rows])
    y_test = np.asarray([int(bool(row["labels"]["withinBudget"])) for row in test_rows])

    train_rate = float(y_train.mean())
    models = {}

    models["empirical"] = {
        "kind": "classification",
        "train": classify_metrics(y_train, constant_proba(train_rate, len(y_train))),
        "test": classify_metrics(y_test, constant_proba(train_rate, len(y_test))),
    }

    logistic = Pipeline(
        [
            ("impute", SimpleImputer(strategy="median", add_indicator=True)),
            ("scale", StandardScaler()),
            ("model", LogisticRegression(max_iter=500)),
        ]
    )
    forest = Pipeline(
        [
            ("impute", SimpleImputer(strategy="median", add_indicator=True)),
            (
                "model",
                RandomForestClassifier(
                    n_estimators=100,
                    max_depth=3,
                    min_samples_leaf=4,
                    random_state=1,
                ),
            ),
        ]
    )
    if len(np.unique(y_train)) == 2:
        logistic.fit(x_train, y_train)
        forest.fit(x_train, y_train)
        models["logistic"] = {
            "kind": "classification",
            "train": classify_metrics(y_train, logistic.predict_proba(x_train)[:, 1]),
            "test": classify_metrics(y_test, logistic.predict_proba(x_test)[:, 1]),
        }
        models["randomForest"] = {
            "kind": "classification",
            "train": classify_metrics(y_train, forest.predict_proba(x_train)[:, 1]),
            "test": classify_metrics(y_test, forest.predict_proba(x_test)[:, 1]),
        }
        booster = lgb.LGBMClassifier(
            n_estimators=40,
            learning_rate=0.05,
            num_leaves=7,
            max_depth=3,
            min_child_samples=8,
            subsample=0.9,
            colsample_bytree=0.9,
            random_state=1,
            verbosity=-1,
        )
        booster.fit(x_train, y_train)
        models["lightgbm"] = {
            "kind": "classification",
            "train": classify_metrics(y_train, booster.predict_proba(x_train)[:, 1]),
            "test": classify_metrics(y_test, booster.predict_proba(x_test)[:, 1]),
        }
        xgb_clf = xgb.XGBClassifier(
            n_estimators=40,
            learning_rate=0.05,
            max_depth=3,
            min_child_weight=8,
            subsample=0.9,
            colsample_bytree=0.9,
            tree_method="hist",
            random_state=1,
            n_jobs=1,
            verbosity=0,
        )
        xgb_clf.fit(x_train, y_train)
        models["xgboost"] = {
            "kind": "classification",
            "train": classify_metrics(y_train, xgb_clf.predict_proba(x_train)[:, 1]),
            "test": classify_metrics(y_test, xgb_clf.predict_proba(x_test)[:, 1]),
        }
    else:
        models["logistic"] = {"skipped": "train labels have one class"}
        models["randomForest"] = {"skipped": "train labels have one class"}
        models["lightgbm"] = {"skipped": "train labels have one class"}
        models["xgboost"] = {"skipped": "train labels have one class"}

    duration_train = [
        row
        for row in train_rows
        if row["labels"]["withinBudget"] is True and row["labels"]["durationMs"] is not None
    ]
    duration_test = [
        row
        for row in test_rows
        if row["labels"]["withinBudget"] is True and row["labels"]["durationMs"] is not None
    ]
    xd_train = matrix(duration_train, names)
    xd_test = matrix(duration_test, names)
    yd_train = np.asarray([float(row["labels"]["durationMs"]) for row in duration_train])
    yd_test = np.asarray([float(row["labels"]["durationMs"]) for row in duration_test])
    mean_duration = float(yd_train.mean()) if len(yd_train) else None

    bytes_means: dict[float, list[float]] = {}
    for row, value in zip(duration_train, yd_train):
        bytes_means.setdefault(float(row["features"]["bytes"]), []).append(float(value))
    bytes_mean = {key: float(np.mean(vals)) for key, vals in bytes_means.items()}

    def by_bytes(rows: list[dict]) -> np.ndarray:
        fallback = mean_duration or 0.0
        return np.asarray([
            bytes_mean.get(float(row["features"]["bytes"]), fallback) for row in rows
        ])

    duration_models = {
        "trainMean": {
            "train": regress_metrics(yd_train, np.full(len(yd_train), mean_duration or 0.0)),
            "test": regress_metrics(yd_test, np.full(len(yd_test), mean_duration or 0.0)),
        },
        "bytesMean": {
            "train": regress_metrics(yd_train, by_bytes(duration_train)),
            "test": regress_metrics(yd_test, by_bytes(duration_test)),
        },
    }
    if len(duration_train) >= 8:
        ridge = Pipeline(
            [
                ("impute", SimpleImputer(strategy="median", add_indicator=True)),
                ("scale", StandardScaler()),
                ("model", Ridge(alpha=1.0)),
            ]
        )
        forest_reg = Pipeline(
            [
                ("impute", SimpleImputer(strategy="median", add_indicator=True)),
                (
                    "model",
                    RandomForestRegressor(
                        n_estimators=100,
                        max_depth=3,
                        min_samples_leaf=4,
                        random_state=1,
                    ),
                ),
            ]
        )
        lgb_reg = lgb.LGBMRegressor(
            n_estimators=40,
            learning_rate=0.05,
            num_leaves=7,
            max_depth=3,
            min_child_samples=8,
            subsample=0.9,
            colsample_bytree=0.9,
            random_state=1,
            verbosity=-1,
        )
        ridge.fit(xd_train, yd_train)
        forest_reg.fit(xd_train, yd_train)
        xgb_reg = xgb.XGBRegressor(
            n_estimators=40,
            learning_rate=0.05,
            max_depth=3,
            min_child_weight=8,
            subsample=0.9,
            colsample_bytree=0.9,
            tree_method="hist",
            random_state=1,
            n_jobs=1,
            verbosity=0,
        )
        lgb_reg.fit(xd_train, yd_train)
        xgb_reg.fit(xd_train, yd_train)
        duration_models["ridge"] = {
            "train": regress_metrics(yd_train, ridge.predict(xd_train)),
            "test": regress_metrics(yd_test, ridge.predict(xd_test)),
        }
        duration_models["randomForest"] = {
            "train": regress_metrics(yd_train, forest_reg.predict(xd_train)),
            "test": regress_metrics(yd_test, forest_reg.predict(xd_test)),
        }
        duration_models["lightgbm"] = {
            "train": regress_metrics(yd_train, lgb_reg.predict(xd_train)),
            "test": regress_metrics(yd_test, lgb_reg.predict(xd_test)),
        }
        duration_models["xgboost"] = {
            "train": regress_metrics(yd_train, xgb_reg.predict(xd_train)),
            "test": regress_metrics(yd_test, xgb_reg.predict(xd_test)),
        }

    pair_known = sum(1 for row in peer_rows if row["features"].get("pair"))
    report = {
        "trainPath": str(TRAIN_PATH),
        "rowsExported": len(rows),
        "peerMultiCandidate": len(peer_rows),
        "split": split,
        "trainN": len(train_rows),
        "testN": len(test_rows),
        "trainPositive": int(y_train.sum()),
        "testPositive": int(y_test.sum()),
        "pairKnown": pair_known,
        "failures": int(sum(1 for row in peer_rows if row["labels"]["withinBudget"] is False)),
        "featureCount": len(names),
        "features": names,
        "classification": models,
        "durationMs": duration_models,
        "assignmentUnchanged": True,
    }
    REPORT_PATH.write_text(f"{json.dumps(report, indent=2)}\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
