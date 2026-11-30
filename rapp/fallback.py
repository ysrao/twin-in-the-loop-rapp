"""Closed-loop fallback and post-application verification.

The guarded search (search.optimise) scores candidates in the twin and
emits only guardrail-passing changes. This module closes the loop at
application time, in three steps:

  1. RANK   -- every distinct guardrail-passing candidate the search
               evaluated is kept as a ranked list, best first. The
               rApp never holds a single take-it-or-leave-it answer.
  2. VERIFY -- after a candidate is applied, the live counters are
               compared with what the twin predicted for that cell
               (coverage, cell-edge RSRP, capacity). A candidate is
               only accepted once the counters confirm the prediction
               within the policy tolerances.
  3. FALL BACK -- if verification fails, the change is rolled back to
               the as-built configuration and the next-best candidate
               is tried. If no candidate verifies, the network stays
               on the as-built configuration and the twin is flagged
               for recalibration: a prediction the counters contradict
               is drift, and drift stops the loop rather than being
               overridden.

The rApp itself can never override the gate. The only override is a
human operator acting outside this loop, on the record.

apply_fn / measure_fn are the deployment seam: in the notebook they
are the study harness; on a bench they bind to the O1/A1 enforcement
path and the PM counter feed. Both are called with plain dicts so the
audit trail below is exactly what an operator would see.
"""
import copy

VERIFY_KEYS = ("coverage_pct", "edge_rsrp_p5", "capacity_weighted_se")

DEFAULT_TOLERANCES = {
    "coverage_tol_pts": 1.0,      # coverage may land within 1 pt of prediction
    "edge_tol_db": 1.0,           # cell-edge RSRP within 1 dB of prediction
    "capacity_tol_frac": 0.10,    # capacity within 10% of prediction
}


def _config_key(cfg):
    return (
        tuple(cfg.get("tilts", [])),
        tuple(cfg.get("azimuths", [])),
        cfg.get("power_offset_db", 0.0),
    )


def rank_candidates(history, base_config=None, limit=None):
    """Ranked, de-duplicated guardrail-passing candidates from a
    search history (search.optimise's fifth return value), best
    objective first. The as-built configuration itself is excluded --
    it is the rollback target, not a candidate."""
    base_key = _config_key(base_config) if base_config else None
    seen = {}
    for entry in history:
        if not entry.get("guardrail_pass"):
            continue
        key = _config_key(entry["config"])
        if base_key is not None and key == base_key:
            continue
        prev = seen.get(key)
        if prev is None or entry["capacity"] > prev["capacity"]:
            seen[key] = entry
    ranked = sorted(seen.values(), key=lambda e: -e["capacity"])
    return ranked[:limit] if limit else ranked


def verify_prediction(predicted, measured, tolerances=None):
    """Compare twin-predicted KPIs with the counters measured after
    application. Returns (ok, discrepancies) where discrepancies maps
    each failed KPI to (predicted, measured). Only KPIs present in
    both dicts are checked."""
    tol = {**DEFAULT_TOLERANCES, **(tolerances or {})}
    bad = {}
    if "coverage_pct" in predicted and "coverage_pct" in measured:
        if abs(measured["coverage_pct"] - predicted["coverage_pct"]) \
                > tol["coverage_tol_pts"]:
            bad["coverage_pct"] = (predicted["coverage_pct"],
                                   measured["coverage_pct"])
    if "edge_rsrp_p5" in predicted and "edge_rsrp_p5" in measured:
        if abs(measured["edge_rsrp_p5"] - predicted["edge_rsrp_p5"]) \
                > tol["edge_tol_db"]:
            bad["edge_rsrp_p5"] = (predicted["edge_rsrp_p5"],
                                   measured["edge_rsrp_p5"])
    if "capacity_weighted_se" in predicted \
            and "capacity_weighted_se" in measured:
        p = predicted["capacity_weighted_se"]
        if p > 0 and abs(measured["capacity_weighted_se"] - p) \
                > tol["capacity_tol_frac"] * p:
            bad["capacity_weighted_se"] = (p,
                                           measured["capacity_weighted_se"])
    return (not bad), bad


def apply_with_fallback(candidates, predicted_kpis, base_config,
                        apply_fn, measure_fn, tolerances=None):
    """Try ranked candidates in order, verifying each against the
    counters after application.

    candidates      : output of rank_candidates (or any list of
                      history-style entries with 'config' and 'label')
    predicted_kpis  : callable config -> twin-predicted KPI dict
    apply_fn        : callable config -> None (enforce a configuration)
    measure_fn      : callable () -> measured KPI dict from counters

    Returns a result dict:
      status  : 'applied' | 'no_change'
      config  : the verified configuration in force at the end
                (base_config when status is 'no_change')
      audit   : one record per attempt, in order
      recalibration_required : True when at least one candidate was
                applied but contradicted by the counters -- the twin
                no longer matches the network and must be recalibrated
                before the next run.
    """
    audit = []
    drift_seen = False
    for rank, cand in enumerate(candidates, start=1):
        cfg = cand["config"]
        predicted = predicted_kpis(cfg)
        apply_fn(copy.deepcopy(cfg))
        measured = measure_fn()
        ok, bad = verify_prediction(predicted, measured, tolerances)
        audit.append({
            "rank": rank,
            "label": cand.get("label", f"candidate {rank}"),
            "config": copy.deepcopy(cfg),
            "predicted": {k: predicted.get(k) for k in VERIFY_KEYS},
            "measured": {k: measured.get(k) for k in VERIFY_KEYS},
            "verified": bool(ok),
            "discrepancies": bad,
            "action": "accepted" if ok else "rolled_back",
        })
        if ok:
            return {"status": "applied", "config": cfg,
                    "audit": audit,
                    "recalibration_required": drift_seen}
        drift_seen = True
        apply_fn(copy.deepcopy(base_config))  # roll back before next try
    return {"status": "no_change", "config": base_config,
            "audit": audit, "recalibration_required": drift_seen}
