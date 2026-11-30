"""Self-test for rapp/fallback.py -- deterministic stub harness.

Run: python tests/test_fallback.py   (from the repo root)
"""
import sys, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from rapp.fallback import rank_candidates, verify_prediction, apply_with_fallback

BASE = {"tilts": [4.0, 4.0, 4.0], "azimuths": [0.0, 120.0, 240.0],
        "power_offset_db": 0.0}

def cfg(tilt):
    c = dict(BASE); c["tilts"] = [tilt, 4.0, 4.0]; return c

HISTORY = [
    {"label": "tilt sector0 -> 6", "config": cfg(6.0), "capacity": 3.10,
     "coverage": 97.0, "guardrail_pass": True},
    {"label": "tilt sector0 -> 8", "config": cfg(8.0), "capacity": 3.30,
     "coverage": 97.5, "guardrail_pass": True},
    {"label": "tilt sector0 -> 2", "config": cfg(2.0), "capacity": 3.50,
     "coverage": 90.0, "guardrail_pass": False},   # best capacity, fails gate
    {"label": "tilt sector0 -> 6 dup", "config": cfg(6.0), "capacity": 3.05,
     "coverage": 97.0, "guardrail_pass": True},    # duplicate config
    {"label": "as-built", "config": dict(BASE), "capacity": 2.90,
     "coverage": 96.0, "guardrail_pass": True},    # the base itself
]

PRED = {  # twin predictions per config tilt
    8.0: {"coverage_pct": 97.5, "edge_rsrp_p5": -102.0, "capacity_weighted_se": 3.30},
    6.0: {"coverage_pct": 97.0, "edge_rsrp_p5": -101.0, "capacity_weighted_se": 3.10},
}

def predicted_kpis(c):
    return PRED[c["tilts"][0]]

fails = []
def check(name, cond):
    print(("PASS" if cond else "FAIL"), name)
    if not cond: fails.append(name)

# 1. Ranking: gate-failures, duplicates and the as-built are excluded;
#    order is by capacity among what passes.
ranked = rank_candidates(HISTORY, BASE)
check("ranking keeps only passing non-base candidates",
      [r["config"]["tilts"][0] for r in ranked] == [8.0, 6.0])

# 2. Verification tolerances.
ok, bad = verify_prediction(PRED[8.0],
    {"coverage_pct": 97.2, "edge_rsrp_p5": -102.4, "capacity_weighted_se": 3.25})
check("verify accepts an in-tolerance measurement", ok and not bad)
ok, bad = verify_prediction(PRED[8.0],
    {"coverage_pct": 94.0, "edge_rsrp_p5": -102.4, "capacity_weighted_se": 3.25})
check("verify rejects a coverage miss and names it", (not ok) and "coverage_pct" in bad)

# 3. Fallback: the top candidate is contradicted by the counters, the
#    next-best verifies and stays applied.
applied = []
state = {"live": None}
def apply_fn(c):
    applied.append(c["tilts"][0]); state["live"] = c["tilts"][0]
def measure_fn():
    if state["live"] == 8.0:   # counters contradict the twin for the top pick
        return {"coverage_pct": 93.0, "edge_rsrp_p5": -102.0,
                "capacity_weighted_se": 3.30}
    return dict(PRED[6.0])     # second pick matches its prediction
res = apply_with_fallback(ranked, predicted_kpis, BASE, apply_fn, measure_fn)
check("fallback lands on the second candidate",
      res["status"] == "applied" and res["config"]["tilts"][0] == 6.0)
check("audit shows rollback then acceptance",
      [a["action"] for a in res["audit"]] == ["rolled_back", "accepted"])
check("drift on the failed candidate is flagged",
      res["recalibration_required"] is True)
check("apply sequence was try-8, rollback, try-6",
      applied == [8.0, 4.0, 6.0])   # 4.0 = as-built tilt (rollback target)

# 4. Nothing verifies: network stays on as-built, recalibration required.
def measure_bad():
    return {"coverage_pct": 90.0, "edge_rsrp_p5": -110.0,
            "capacity_weighted_se": 2.0}
applied.clear()
res2 = apply_with_fallback(ranked, predicted_kpis, BASE, apply_fn, measure_bad)
check("all-fail leaves the as-built in force",
      res2["status"] == "no_change" and res2["config"] == BASE)
check("all-fail requires recalibration", res2["recalibration_required"] is True)

print("\n%d failure(s)" % len(fails))
sys.exit(1 if fails else 0)
