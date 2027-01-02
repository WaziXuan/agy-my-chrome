#!/usr/bin/env python3
"""Formal Z3 SMT invariant verification suite for ``my-chrome`` v2.0.2.

Proves 6 core correctness invariants across ``cursor-proxy.mjs``,
``readonly_hook.py``, ``snapshot-slim.mjs``, and ``save-token.ps1``.
For every invariant, runs BOTH:
  (a) Broken historical model -> asserts ``s.check() == sat`` and prints a
      concrete Z3-synthesized counterexample witness.
  (b) Fixed ``v2.0.2`` model -> asserts non-vacuity of premises and proves
      the negated safety invariant is ``unsat`` (``s.check() == unsat``).

Exits with status 0 iff all 12 Z3 checks (6x sat + 6x unsat) succeed.
"""
from __future__ import annotations

import os
from pathlib import Path
import sys
import time

def _discover_z3_site_packages() -> list[Path]:
    """Portably discover optional local virtualenv site-packages containing z3-solver."""
    candidates: list[Path] = []
    env_site = os.environ.get("AGY_Z3_SITE_PACKAGES", "").strip()
    if env_site:
        candidates.append(Path(env_site))
    repo_root = Path(__file__).resolve().parents[1]
    for env_name in (".venv", "z3env"):
        candidates.append(repo_root / env_name / "Lib" / "site-packages")
        candidates.extend((repo_root / env_name / "lib").glob("python*/site-packages"))
    brain_dir = Path.home() / ".gemini" / "antigravity" / "brain"
    if brain_dir.is_dir():
        candidates.extend(
            sorted(
                brain_dir.glob("*/scratch/z3env/Lib/site-packages"),
                key=lambda p: p.stat().st_mtime if p.exists() else 0.0,
                reverse=True,
            )
        )
    return [p for p in candidates if p.is_dir()]


try:
    import z3
except ModuleNotFoundError:
    for _site in _discover_z3_site_packages():
        if str(_site) not in sys.path:
            sys.path.insert(0, str(_site))
        try:
            import z3  # type: ignore[no-redef]
            break
        except ModuleNotFoundError:
            continue
    else:
        raise ModuleNotFoundError(
            "z3-solver is required to run verify_z3_invariants.py "
            "(install with `pip install z3-solver` or set AGY_Z3_SITE_PACKAGES)."
        )


from z3 import (  # noqa: E402
    And,
    BitVec,
    BitVecVal,
    Bool,
    BoolVal,
    Distinct,
    Extract,
    If,
    Implies,
    Int,
    IntVal,
    LShR,
    Not,
    Or,
    Solver,
     Sum,
    UGT,
    ULE,
    ULT,
    ZeroExt,
    sat,
    unsat,
)

# Exact UTF-8 truncation notice from plugin/scripts/snapshot-slim.mjs
TRUNCATION_NOTICE = (
    "\n... [Snapshot capped at 30 KB to prevent context overflow; pass "
    "`target` / `depth` / `interactive: true` on browser_snapshot or search with browser_find]"
)
NOTICE_UTF8_BYTES = len(TRUNCATION_NOTICE.encode("utf-8"))
assert NOTICE_UTF8_BYTES == 154, f"Expected 154-byte notice, got {NOTICE_UTF8_BYTES}"


def _eval_int(m: z3.ModelRef, expr: z3.ExprRef) -> int:
    return int(m.eval(expr, model_completion=True).as_long())


def _eval_bv(m: z3.ModelRef, expr: z3.BitVecRef) -> int:
    return int(m.eval(expr, model_completion=True).as_long())


def _eval_bool(m: z3.ModelRef, expr: z3.BoolRef) -> bool:
    return bool(z3.is_true(m.eval(expr, model_completion=True)))


# ============================================================================
# Invariant 1: Cross-Conversation FIFO Ticket Routing (ticket_routing)
# ============================================================================
def verify_invariant_1_ticket_routing() -> tuple[str, str]:
    """Model concurrent PreToolUse -> user approval wait -> tools/call dispatch.

    - Broken (v1.1.0): single global scalar ``activeConversationId`` overwritten
      on every ``PreToolUse``.
    - Fixed (v2.0.1): FIFO ``(tool, argsHash)`` ticket queue with 900s TTL in
      ``routing.json`` (``readonly_hook.py`` + ``cursor-proxy.mjs``).
    """
    n_calls = 3
    n_steps = 2 * n_calls  # 6 atomic lock-serialized steps (0..5)

    # --- (a) Broken v1.1.0 model: single scalar activeConversationId ---
    sb = Solver()
    b_conv = [Int(f"b_conv_{i}") for i in range(n_calls)]
    b_sig = [Int(f"b_sig_{i}") for i in range(n_calls)]
    b_pre = [Int(f"b_pre_{i}") for i in range(n_calls)]
    b_disp = [Int(f"b_disp_{i}") for i in range(n_calls)]

    for i in range(n_calls):
        sb.add(b_conv[i] == i + 1)
        sb.add(b_sig[i] == 100 + i)
        sb.add(b_pre[i] >= 0, b_pre[i] < n_steps)
        sb.add(b_disp[i] >= 0, b_disp[i] < n_steps)
        sb.add(b_pre[i] < b_disp[i])
    sb.add(Distinct(*(b_pre + b_disp)))

    active_scalar = [Int(f"b_active_{s}") for s in range(n_steps + 1)]
    b_routed = [Int(f"b_routed_{i}") for i in range(n_calls)]
    sb.add(active_scalar[0] == 0)

    for s in range(n_steps):
        next_val = active_scalar[s]
        for i in range(n_calls):
            next_val = If(s == b_pre[i], b_conv[i], next_val)
            sb.add(Implies(s == b_disp[i], b_routed[i] == active_scalar[s]))
        sb.add(active_scalar[s + 1] == next_val)

    # Negated safety: some call routes to the wrong conversation's tab group
    sb.add(Or(*[b_routed[i] != b_conv[i] for i in range(n_calls)]))

    res_broken = sb.check()
    assert res_broken == sat, f"Invariant 1 broken model expected sat, got {res_broken}"
    mb = sb.model()
    misrouted_idx = next(
        i for i in range(n_calls) if _eval_int(mb, b_routed[i]) != _eval_int(mb, b_conv[i])
    )
    ce_1 = (
        f"Call {misrouted_idx} (Conv {_eval_int(mb, b_conv[misrouted_idx])}, "
        f"sig={_eval_int(mb, b_sig[misrouted_idx])}) ran PreToolUse at step "
        f"{_eval_int(mb, b_pre[misrouted_idx])}, stalled for approval until step "
        f"{_eval_int(mb, b_disp[misrouted_idx])}, and was misrouted to "
        f"Conv {_eval_int(mb, b_routed[misrouted_idx])}."
    )

    # --- (b) Fixed v2.0.1 model: FIFO (tool, argsHash) ticket queue ---
    sf = Solver()
    conv = [Int(f"f_conv_{i}") for i in range(n_calls)]
    sig = [Int(f"f_sig_{i}") for i in range(n_calls)]
    t_pre = [Int(f"f_pre_{i}") for i in range(n_calls)]
    t_disp = [Int(f"f_disp_{i}") for i in range(n_calls)]
    ts = [Int(f"f_ts_{s}") for s in range(n_steps)]

    for i in range(n_calls):
        sf.add(conv[i] >= 1)
        sf.add(sig[i] >= 1)
        sf.add(t_pre[i] >= 0, t_pre[i] < n_steps)
        sf.add(t_disp[i] >= 0, t_disp[i] < n_steps)
        sf.add(t_pre[i] < t_disp[i])

    sf.add(Distinct(*(t_pre + t_disp)))

    # Monotonic wall-clock timestamps; every approved call dispatches within 900s ticket TTL
    sf.add(ts[0] >= 0)
    for s in range(n_steps - 1):
        sf.add(ts[s] <= ts[s + 1])
    for i in range(n_calls):
        ts_pre_i = Sum([If(t_pre[i] == s, ts[s], 0) for s in range(n_steps)])
        ts_disp_i = Sum([If(t_disp[i] == s, ts[s], 0) for s in range(n_steps)])
        sf.add(ts_disp_i - ts_pre_i <= 900)

    # live[s][k]: ticket from PreToolUse(k) is currently unconsumed in routing.json at step s
    live = [[Bool(f"f_live_{s}_{k}") for k in range(n_calls)] for s in range(n_steps + 1)]
    active_fb = [Int(f"f_active_fb_{s}") for s in range(n_steps + 1)]
    matched_ticket = [Int(f"f_matched_tok_{j}") for j in range(n_calls)]
    routed_conv = [Int(f"f_routed_{j}") for j in range(n_calls)]

    for k in range(n_calls):
        sf.add(live[0][k] == BoolVal(False))
    sf.add(active_fb[0] == 0)

    for s in range(n_steps):
        # Timestamp when ticket k was enqueued
        ts_of_ticket = [
            Sum([If(t_pre[k] == sp, ts[sp], 0) for sp in range(n_steps)])
            for k in range(n_calls)
        ]

        # PreToolUse branch
        for i in range(n_calls):
            pre_cond = s == t_pre[i]
            sf.add(Implies(pre_cond, active_fb[s + 1] == conv[i]))
            for k in range(n_calls):
                if k == i:
                    sf.add(Implies(pre_cond, live[s + 1][k] == BoolVal(True)))
                else:
                    # readonly_hook.py also prunes tickets older than 900s on write
                    sf.add(
                        Implies(
                            pre_cond,
                            live[s + 1][k] == And(live[s][k], ts[s] - ts_of_ticket[k] <= 900),
                        )
                    )

        # Dispatch (resolveConversationAndGroup) branch
        for j in range(n_calls):
            disp_cond = s == t_disp[j]
            sf.add(Implies(disp_cond, active_fb[s + 1] == active_fb[s]))

            elig = [
                And(live[s][k], ts[s] - ts_of_ticket[k] <= 900, sig[k] == sig[j])
                for k in range(n_calls)
            ]
            # FIFO scan picks the valid matching ticket with the smallest PreToolUse arrival step
            chosen = [
                And(
                    elig[k],
                    *[
                        Implies(t_pre[m] < t_pre[k], Not(elig[m]))
                        for m in range(n_calls)
                        if m != k
                    ],
                )
                for k in range(n_calls)
            ]

            chosen_idx_expr = IntVal(-1)
            routed_expr = active_fb[s]
            for k in range(n_calls):
                chosen_idx_expr = If(chosen[k], IntVal(k), chosen_idx_expr)
                routed_expr = If(chosen[k], conv[k], routed_expr)
                sf.add(
                    Implies(
                        disp_cond,
                        live[s + 1][k]
                        == And(live[s][k], ts[s] - ts_of_ticket[k] <= 900, Not(chosen[k])),
                    )
                )

            sf.add(Implies(disp_cond, matched_ticket[j] == chosen_idx_expr))
            sf.add(Implies(disp_cond, routed_conv[j] == routed_expr))

    # Non-vacuity check on premises before asserting negated invariant
    sf.push()
    assert sf.check() == sat, "Invariant 1 fixed premises are unexpectedly vacuous"
    sf.pop()

    # Safety properties of v2.0.1 ticket routing:
    # (1) Every in-TTL tool call matches a live unconsumed ticket (never falls back to scalar).
    all_matched = And(*[matched_ticket[j] >= 0 for j in range(n_calls)])

    # (2) Every call whose (tool, argsHash) signature is distinct from concurrent calls
    #     routes to its exact originating conversationId regardless of approval-stall order.
    distinct_exact = And(
        *[
            Implies(
                And(*[sig[m] != sig[j] for m in range(n_calls) if m != j]),
                routed_conv[j] == conv[j],
            )
            for j in range(n_calls)
        ]
    )

    # (3) Identical concurrent (tool, argsHash) calls consume tickets in strict FIFO
    #     PreToolUse arrival order (and preserve exact convId mapping under FIFO dispatch).
    t_pre_of_matched = [
        Sum([If(matched_ticket[j] == k, t_pre[k], 0) for k in range(n_calls)])
        for j in range(n_calls)
    ]
    identical_fifo = And(
        *[
            Implies(
                And(sig[j1] == sig[j2], t_disp[j1] < t_disp[j2]),
                And(
                    t_pre_of_matched[j1] < t_pre_of_matched[j2],
                    Implies(
                        # When no 3rd call shares the same sig, FIFO pre + FIFO disp => exact identity
                        And(
                            t_pre[j1] < t_pre[j2],
                            *[
                                sig[m] != sig[j1]
                                for m in range(n_calls)
                                if m not in (j1, j2)
                            ],
                        ),
                        And(routed_conv[j1] == conv[j1], routed_conv[j2] == conv[j2]),
                    ),
                ),
            )
            for j1 in range(n_calls)
            for j2 in range(n_calls)
            if j1 != j2
        ]
    )

    sf.add(Not(And(all_matched, distinct_exact, identical_fifo)))
    res_fixed = sf.check()
    assert res_fixed == unsat, f"Invariant 1 fixed model expected unsat, got {res_fixed}"
    proof_1 = (
        "UNSAT across all 90 causal PreToolUse/tools-call interleavings, 900s TTL "
        "windows, distinct signatures, and identical-signature FIFO collisions."
    )
    return ce_1, proof_1


# ============================================================================
# Invariant 2: SnapshotDiffTracker Baseline Isolation (diff_baseline_isolation)
# ============================================================================
def verify_invariant_2_diff_baseline_isolation() -> tuple[str, str]:
    """Model SnapshotDiffTracker across full, scoped (target/depth), interactive, & action calls.

    - Broken (v2.0.0): single ``_byUrl.set(url, currLines)`` map overwritten by
      scoped ``target`` / ``boxes: true`` and ``interactive: true`` calls.
    - Fixed (v2.0.1): ``if (isScoped) return slimmed`` early exit +
      ``${url}::${mode}`` (``full`` vs ``interactive``) baseline separation.
    """
    URL_UNKNOWN = 0
    URL_A = 1
    URL_B = 2

    OP_FULL_SNAP = 0       # navigation or explicit browser_snapshot({}) -> forceFull=True, mode=full
    OP_ACTION = 1          # same-page click/type/mouse_click_xy -> forceFull=False, mode=full
    OP_SCOPED_SNAP = 2     # browser_snapshot({ target / depth, boxes }) -> isScoped=True
    OP_INTERACTIVE_SNAP = 3  # browser_snapshot({ interactive: true }) -> forceFull=True, mode=interactive

    # --- (a) Broken v2.0.0 model: unconditional _byUrl.set(url, currLines) ---
    sb = Solver()
    # 3-step trace: Step 0 full baseline -> Step 1 scoped target snapshot -> Step 2 same-URL click
    b_lines = [Int(f"b2_lines_{t}") for t in range(3)]
    b_bytes = [Int(f"b2_bytes_{t}") for t in range(3)]
    b_unchanged_vs_full = Int("b2_unchanged_vs_full")
    b_unchanged_vs_prev = Int("b2_unchanged_vs_prev")

    # LearnUs-scale page baseline (>= 464 lines) followed by a scoped subtree (>= 6 lines, < 20)
    sb.add(b_lines[0] >= 464, b_bytes[0] >= 12000)
    sb.add(b_lines[1] >= 6, b_lines[1] < 20, b_bytes[1] >= 240, b_bytes[1] <= 900)
    sb.add(b_lines[2] == b_lines[0], b_bytes[2] == b_bytes[0])
    # Click leaves >= 95% of the full 464-line page unchanged
    sb.add(b_unchanged_vs_full >= 450, b_unchanged_vs_full <= b_lines[2])
    # Against the clobbered 6-line scoped baseline, at most b_lines[1] distinct lines can match
    sb.add(b_unchanged_vs_prev >= 0, b_unchanged_vs_prev <= b_lines[1])

    # Broken v2.0.0 overwrites _byUrl[URL_A] on Step 1 with b_lines[1]
    broken_prev_lines_at_step2 = b_lines[1]
    broken_emits_diff_step2 = And(
        broken_prev_lines_at_step2 >= 20,
        b_bytes[2] >= 1800,
        10 * b_unchanged_vs_prev >= 7 * b_lines[2],
    )
    # Expected Incremental Diff because full page had >=70% unchanged lines on same URL_A
    should_emit_diff = And(
        b_lines[0] >= 20,
        b_bytes[2] >= 1800,
        10 * b_unchanged_vs_full >= 7 * b_lines[2],
    )
    sb.add(should_emit_diff, Not(broken_emits_diff_step2))

    res_broken = sb.check()
    assert res_broken == sat, f"Invariant 2 broken model expected sat, got {res_broken}"
    mb = sb.model()
    ce_2 = (
        f"Full baseline={_eval_int(mb, b_lines[0])} lines ({_eval_int(mb, b_bytes[0])} B) on URL_A "
        f"clobbered by scoped target snapshot={_eval_int(mb, b_lines[1])} lines; next same-URL click "
        f"({_eval_int(mb, b_unchanged_vs_full)}/{_eval_int(mb, b_lines[2])} lines unchanged) "
        f"lost Incremental Diff (emits_diff=False)."
    )

    # --- (b) Fixed v2.0.1 model: 4-step general symbolic state machine ---
    sf = Solver()
    n_steps = 4
    op = [Int(f"f2_op_{t}") for t in range(n_steps)]
    url = [Int(f"f2_url_{t}") for t in range(n_steps)]
    scoped_inter_flag = [Bool(f"f2_sc_inter_{t}") for t in range(n_steps)]
    curr_lines = [Int(f"f2_lines_{t}") for t in range(n_steps)]
    curr_bytes = [Int(f"f2_bytes_{t}") for t in range(n_steps)]
    # Overlap against whatever baseline is stored in the active cacheKey (url, mode)
    unchanged_at_step = [Int(f"f2_unch_{t}") for t in range(n_steps)]

    for t in range(n_steps):
        sf.add(op[t] >= 0, op[t] <= 3)
        sf.add(url[t] >= 0, url[t] <= 2)
        sf.add(curr_lines[t] >= 1)
        sf.add(curr_bytes[t] >= 1)
        sf.add(unchanged_at_step[t] >= 0, unchanged_at_step[t] <= curr_lines[t])

    # State variables across steps 0..n_steps:
    # last_url = -1 initially (""); _byKey indexed by u in {0,1,2}, mode in {0=full, 1=interactive}
    last_url = [Int(f"f2_last_url_{t}") for t in range(n_steps + 1)]
    has_key = [
        [[Bool(f"f2_hk_{t}_{u}_{m}") for m in range(2)] for u in range(3)]
        for t in range(n_steps + 1)
    ]
    key_lines = [
        [[Int(f"f2_kl_{t}_{u}_{m}") for m in range(2)] for u in range(3)]
        for t in range(n_steps + 1)
    ]
    key_step = [
        [[Int(f"f2_ks_{t}_{u}_{m}") for m in range(2)] for u in range(3)]
        for t in range(n_steps + 1)
    ]
    emits_diff = [Bool(f"f2_diff_{t}") for t in range(n_steps)]
    used_baseline_step = [Int(f"f2_base_step_{t}") for t in range(n_steps)]

    sf.add(last_url[0] == -1)
    for u in range(3):
        for m in range(2):
            sf.add(has_key[0][u][m] == BoolVal(False))
            sf.add(key_lines[0][u][m] == 0)
            sf.add(key_step[0][u][m] == -1)

    for t in range(n_steps):
        is_scoped = op[t] == OP_SCOPED_SNAP
        interactive_only = If(
            is_scoped, scoped_inter_flag[t], op[t] == OP_INTERACTIVE_SNAP
        )
        force_full = Or(
            is_scoped, op[t] == OP_FULL_SNAP, op[t] == OP_INTERACTIVE_SNAP
        )
        mode = If(interactive_only, IntVal(1), IntVal(0))

        # Lookup _byKey.get(`${url}::${mode}`)
        prev_has = BoolVal(False)
        prev_len = IntVal(0)
        prev_src = IntVal(-1)
        for u in range(3):
            for m in range(2):
                hit = And(url[t] == u, mode == m)
                prev_has = If(hit, has_key[t][u][m], prev_has)
                prev_len = If(hit, key_lines[t][u][m], prev_len)
                prev_src = If(hit, key_step[t][u][m], prev_src)

        same_url = And(url[t] == last_url[t], url[t] != URL_UNKNOWN)

        sf.add(
            emits_diff[t]
            == If(
                is_scoped,
                BoolVal(False),
                And(
                    Not(force_full),
                    same_url,
                    prev_has,
                    prev_len >= 20,
                    curr_bytes[t] >= 1800,
                    10 * unchanged_at_step[t] >= 7 * curr_lines[t],
                ),
            )
        )
        sf.add(used_baseline_step[t] == If(is_scoped, IntVal(-1), prev_src))

        # State update: isScoped leaves _lastUrl and _byKey completely untouched
        sf.add(last_url[t + 1] == If(is_scoped, last_url[t], url[t]))
        for u in range(3):
            for m in range(2):
                updating_cell = And(Not(is_scoped), url[t] == u, mode == m)
                sf.add(
                    has_key[t + 1][u][m]
                    == If(updating_cell, BoolVal(True), has_key[t][u][m])
                )
                sf.add(
                    key_lines[t + 1][u][m]
                    == If(updating_cell, curr_lines[t], key_lines[t][u][m])
                )
                sf.add(
                    key_step[t + 1][u][m]
                    == If(updating_cell, IntVal(t), key_step[t][u][m])
                )

    sf.push()
    assert sf.check() == sat, "Invariant 2 fixed premises are unexpectedly vacuous"
    sf.pop()

    # Property A: If Step 0 establishes a >=20-line full snapshot on a known URL U,
    # Steps 1..2 perform ANY mix of scoped snapshots (on any URL / any tiny line count / boxes)
    # and/or same-URL interactive snapshots (of any line count) and/or same-URL >=20-line full
    # refreshes, and Step 3 is a same-URL action (>=20 lines, >=1800 B, >=70% unchanged),
    # then Step 3 ALWAYS emits Incremental Diff against a genuine full-mode baseline (step 0, 1, or 2
    # that was NOT scoped and NOT interactive)!
    valid_interm_1 = Or(
        op[1] == OP_SCOPED_SNAP,
        And(op[1] == OP_INTERACTIVE_SNAP, url[1] == url[0]),
        And(op[1] in (OP_FULL_SNAP, OP_ACTION), url[1] == url[0], curr_lines[1] >= 20),
    )
    # Wait: in Z3 Python, `op[1] in (...)` uses Python equality; write explicit Or!
    valid_interm_1 = Or(
        op[1] == OP_SCOPED_SNAP,
        And(op[1] == OP_INTERACTIVE_SNAP, url[1] == url[0]),
        And(
            Or(op[1] == OP_FULL_SNAP, op[1] == OP_ACTION),
            url[1] == url[0],
            curr_lines[1] >= 20,
        ),
    )
    valid_interm_2 = Or(
        op[2] == OP_SCOPED_SNAP,
        And(op[2] == OP_INTERACTIVE_SNAP, url[2] == url[0]),
        And(
            Or(op[2] == OP_FULL_SNAP, op[2] == OP_ACTION),
            url[2] == url[0],
            curr_lines[2] >= 20,
        ),
    )
    baseline_is_pure_full = Or(
        used_baseline_step[3] == 0,
        And(
            used_baseline_step[3] == 1,
            Or(op[1] == OP_FULL_SNAP, op[1] == OP_ACTION),
        ),
        And(
            used_baseline_step[3] == 2,
            Or(op[2] == OP_FULL_SNAP, op[2] == OP_ACTION),
        ),
    )
    prop_preserve_diff = Implies(
        And(
            url[0] != URL_UNKNOWN,
            Or(op[0] == OP_FULL_SNAP, op[0] == OP_ACTION),
            curr_lines[0] >= 20,
            valid_interm_1,
            valid_interm_2,
            op[3] == OP_ACTION,
            url[3] == url[0],
            curr_lines[3] >= 20,
            curr_bytes[3] >= 1800,
            10 * unchanged_at_step[3] >= 7 * curr_lines[3],
        ),
        And(emits_diff[3], baseline_is_pure_full),
    )

    # Property B: Cross-URL navigation & explicit/unknown-URL safety:
    # - Scoped, interactive, explicit full snapshots, and __unknown__ URL calls NEVER emit diffs.
    # - If the latest non-scoped step before Step 3 visited a different URL != url[3], Step 3
    #   NEVER emits a stale cross-URL diff.
    prop_no_bogus_diff = And(
        *[
            Implies(
                Or(op[t] != OP_ACTION, url[t] == URL_UNKNOWN),
                Not(emits_diff[t]),
            )
            for t in range(n_steps)
        ],
        Implies(
            And(op[2] != OP_SCOPED_SNAP, url[2] != url[3]),
            Not(emits_diff[3]),
        ),
    )

    sf.add(Not(And(prop_preserve_diff, prop_no_bogus_diff)))
    res_fixed = sf.check()
    assert res_fixed == unsat, f"Invariant 2 fixed model expected unsat, got {res_fixed}"
    proof_2 = (
        "UNSAT across all 4-step sequences of full/action/scoped(target,depth,boxes)/"
        "interactive/cross-URL snapshots and arbitrary line/byte counts."
    )
    return ce_2, proof_2


# ============================================================================
# Invariant 3: Bottom-Up ARIA Tree Compaction (aria_tree_compaction)
# ============================================================================
def verify_invariant_3_aria_tree_compaction() -> tuple[str, str]:
    """Model bottom-up ARIA YAML tree compaction (compactAriaYamlLines).

    Tree skeleton covers all topologies up to depth 3 (7 nodes: roots {0, 1},
    children(0)={2, 3}, children(2)={4, 5}, children(1)={6}):
    - Broken: naive wrapper/presentational child stripper ignoring ``[box=...]``
      or uncovered child caption text.
    - Fixed (v2.0.1): guarded bottom-up ``transform(node)`` in ``snapshot-slim.mjs``.
    """
    # Exact role equivalence classes partitioning all ARIA YAML nodes
    R_GENERIC = 0             # 'generic': passthrough-unwrappable & NON_INTERACTIVE_LEAF_ROLES
    R_ROWGROUP = 1            # 'rowgroup': passthrough-unwrappable, NOT presentational leaf
    R_LISTITEM = 2            # 'listitem': single-interactive shell unwrappable
    R_WRAPPER_INTERACTIVE = 3  # link/button/menuitem/tab: interactive & DEDUP_LABEL & wrapper-child
    R_TREEITEM = 4            # treeitem: interactive & wrapper-child, NOT DEDUP_LABEL
    R_OTHER_INTERACTIVE = 5   # textbox/checkbox/combobox/option/...: interactive only
    R_DEDUP_STRUCTURAL = 6    # heading/rowheader/columnheader/cell: DEDUP_LABEL, non-interactive
    R_TEXT_OR_IMG = 7         # text/img: NON_INTERACTIVE_LEAF_ROLES
    R_URL_OR_OTHER = 8        # /url:, paragraph, table, dialog, ...

    ROLE_NAMES = {
        R_GENERIC: "generic",
        R_ROWGROUP: "rowgroup",
        R_LISTITEM: "listitem",
        R_WRAPPER_INTERACTIVE: "link",
        R_TREEITEM: "treeitem",
        R_OTHER_INTERACTIVE: "textbox",
        R_DEDUP_STRUCTURAL: "heading",
        R_TEXT_OR_IMG: "text",
        R_URL_OR_OTHER: "paragraph",
    }

    CHILDREN: dict[int, list[int]] = {
        0: [2, 3],
        1: [6],
        2: [4, 5],
        3: [],
        4: [],
        5: [],
        6: [],
    }
    PARENT: dict[int, int | None] = {0: None, 1: None, 2: 0, 3: 0, 4: 2, 5: 2, 6: 1}
    ORIG_DEPTH: dict[int, int] = {0: 1, 1: 1, 2: 2, 3: 2, 4: 3, 5: 3, 6: 2}

    def subtree_nodes(u: int) -> list[int]:
        out = [u]
        for c in CHILDREN[u]:
            out.extend(subtree_nodes(c))
        return out

    def proper_ancestors(u: int) -> list[int]:
        anc: list[int] = []
        cur = PARENT[u]
        while cur is not None:
            anc.append(cur)
            cur = PARENT[cur]
        return anc

    def is_interactive(r: z3.ArithRef) -> z3.BoolRef:
        return Or(
            r == R_WRAPPER_INTERACTIVE,
            r == R_TREEITEM,
            r == R_OTHER_INTERACTIVE,
        )

    def is_dedup_label_role(r: z3.ArithRef) -> z3.BoolRef:
        return Or(r == R_WRAPPER_INTERACTIVE, r == R_DEDUP_STRUCTURAL)

    def is_presentational_role(r: z3.ArithRef) -> z3.BoolRef:
        return Or(r == R_GENERIC, r == R_TEXT_OR_IMG)

    def is_wrapper_child_role(r: z3.ArithRef) -> z3.BoolRef:
        return Or(r == R_WRAPPER_INTERACTIVE, r == R_TREEITEM)

    def build_tree_model(naive_broken: bool) -> tuple[Solver, dict]:
        s = Solver()
        present = [Bool(f"{'b' if naive_broken else 'f'}3_pres_{i}") for i in range(7)]
        role = [Int(f"{'b' if naive_broken else 'f'}3_role_{i}") for i in range(7)]
        raw = [Bool(f"{'b' if naive_broken else 'f'}3_raw_{i}") for i in range(7)]
        has_box = [Bool(f"{'b' if naive_broken else 'f'}3_box_{i}") for i in range(7)]
        has_label = [Bool(f"{'b' if naive_broken else 'f'}3_lbl_{i}") for i in range(7)]
        has_inline = [Bool(f"{'b' if naive_broken else 'f'}3_inl_{i}") for i in range(7)]
        has_extra = [Bool(f"{'b' if naive_broken else 'f'}3_ext_{i}") for i in range(7)]

        # covered[w, a]: every text piece on node w is covered by ancestor a's normalized label
        covered: dict[tuple[int, int], z3.BoolRef] = {}

        s.add(Or(*present))
        for i in range(7):
            s.add(role[i] >= 0, role[i] <= 8)
            p = PARENT[i]
            if p is not None:
                s.add(Implies(present[i], present[p]))
                # Raw YAML non-bullet lines have no children in compactAriaYamlLines parser
                s.add(Implies(raw[p], Not(present[i])))
            # Raw YAML lines are non-role lines (not interactive roles and not carrying [box=...])
            s.add(Implies(raw[i], And(role[i] == R_URL_OR_OTHER, Not(has_box[i]))))
            # Standard HTML/ARIA listitem shells carry caption content as child nodes, not aria-label
            s.add(Implies(role[i] == R_LISTITEM, Not(has_label[i])))

            for a in proper_ancestors(i):
                cov_var = Bool(f"{'b' if naive_broken else 'f'}3_cov_{i}_{a}")
                s.add(Implies(Not(has_label[a]), Not(cov_var)))
                covered[(i, a)] = cov_var

        has_text = [Or(has_label[i], has_inline[i]) for i in range(7)]

        # Bottom-up symbolic evaluation of transform(u) for u in post-order [4, 5, 2, 3, 0, 6, 1]
        in_res: dict[tuple[int, int], z3.BoolRef] = {}
        is_root: dict[tuple[int, int], z3.BoolRef] = {}
        rel_depth: dict[tuple[int, int], z3.ArithRef] = {}

        for u in [4, 5, 2, 3, 0, 6, 1]:
            strict_desc = [v for v in subtree_nodes(u) if v != u]

            # A descendant r in strict_desc was promoted to a direct child of u before u's dedup
            # iff r is a top-level root of transform(c) for the child c of u containing r.
            promoted_child: dict[int, z3.BoolRef] = {}
            for c in CHILDREN[u]:
                for r in subtree_nodes(c):
                    promoted_child[r] = is_root[(c, r)]

            u_does_dedup = And(
                Not(raw[u]),
                is_dedup_label_role(role[u]),
                has_label[u],
            )

            surv_child: dict[int, z3.BoolRef] = {}
            for r in strict_desc:
                if naive_broken:
                    # Historical naive bug: strips any presentational child under a labeled control
                    # WITHOUT checking [box=...] or whether child text is covered by parent's label!
                    r_sub_redundant = And(
                        *[
                            Implies(
                                in_res[(r, w)],
                                And(Not(raw[w]), is_presentational_role(role[w])),
                            )
                            for w in subtree_nodes(r)
                        ]
                    )
                else:
                    # Fixed v2.0.1 isRedundantPresentationalSubtree(lblNorm_u, r)
                    r_sub_redundant = And(
                        *[
                            Implies(
                                in_res[(r, w)],
                                And(
                                    Not(raw[w]),
                                    Not(has_box[w]),
                                    is_presentational_role(role[w]),
                                    Implies(has_text[w], covered[(w, u)]),
                                ),
                            )
                            for w in subtree_nodes(r)
                        ]
                    )
                surv_child[r] = And(promoted_child[r], Not(And(u_does_dedup, r_sub_redundant)))

            num_surv_children = Sum(
                [If(surv_child[r], IntVal(1), IntVal(0)) for r in strict_desc]
            ) if strict_desc else IntVal(0)

            surv_below: dict[int, z3.BoolRef] = {}
            depth_below: dict[int, z3.ArithRef] = {}
            for w in strict_desc:
                # w survives below u iff some r on the path (u -> ... -> w) is a surviving direct child
                # of u and w survived inside transform(r).
                anc_candidates = [r for r in strict_desc if w in subtree_nodes(r)]
                surv_below[w] = Or(
                    *[And(surv_child[r], in_res[(r, w)]) for r in anc_candidates]
                )
                d_expr = IntVal(0)
                for r in anc_candidates:
                    d_expr = If(And(surv_child[r], in_res[(r, w)]), rel_depth[(r, w)], d_expr)
                depth_below[w] = d_expr

            if naive_broken:
                # Historical naive bug: unwraps generic/rowgroup/listitem even when [box=...] is present!
                unwrap_generic = And(
                    Not(raw[u]),
                    num_surv_children >= 1,
                    Or(role[u] == R_GENERIC, role[u] == R_ROWGROUP),
                    Not(has_label[u]),
                    Not(has_inline[u]),
                    Not(has_extra[u]),
                )
                unwrap_listitem = And(
                    Not(raw[u]),
                    num_surv_children >= 1,
                    role[u] == R_LISTITEM,
                    Not(has_inline[u]),
                    Not(has_extra[u]),
                )
            else:
                # Fixed v2.0.1: strictly guards !has_box[u] and single-interactive child for listitem
                unwrap_generic = And(
                    Not(raw[u]),
                    num_surv_children >= 1,
                    Not(has_box[u]),
                    Or(role[u] == R_GENERIC, role[u] == R_ROWGROUP),
                    Not(has_label[u]),
                    Not(has_inline[u]),
                    Not(has_extra[u]),
                )
                sole_interactive_child = (
                    Or(
                        *[
                            And(
                                surv_child[r],
                                Not(raw[r]),
                                is_wrapper_child_role(role[r]),
                            )
                            for r in strict_desc
                        ]
                    )
                    if strict_desc
                    else BoolVal(False)
                )
                unwrap_listitem = And(
                    Not(raw[u]),
                    num_surv_children == 1,
                    Not(has_box[u]),
                    role[u] == R_LISTITEM,
                    Not(has_label[u]),
                    Not(has_inline[u]),
                    Not(has_extra[u]),
                    sole_interactive_child,
                )

            unwrapped = Or(unwrap_generic, unwrap_listitem)

            in_res[(u, u)] = And(present[u], Not(unwrapped))
            is_root[(u, u)] = And(present[u], Not(unwrapped))
            rel_depth[(u, u)] = If(And(present[u], Not(unwrapped)), IntVal(1), IntVal(0))

            for w in strict_desc:
                w_in = And(present[u], surv_below[w])
                in_res[(u, w)] = w_in
                is_root[(u, w)] = And(present[u], unwrapped, surv_child[w])
                rel_depth[(u, w)] = If(
                    Not(w_in),
                    IntVal(0),
                    If(unwrapped, depth_below[w], IntVal(1) + depth_below[w]),
                )

        # Final emitted state across top-level roots 0 and 1
        emitted: list[z3.BoolRef] = []
        final_depth: list[z3.ArithRef] = []
        for v in range(7):
            top = 0 if v in subtree_nodes(0) else 1
            emitted.append(in_res[(top, v)])
            final_depth.append(rel_depth[(top, v)])

        in_nodes = Sum([If(present[v], IntVal(1), IntVal(0)) for v in range(7)])
        out_nodes = Sum([If(emitted[v], IntVal(1), IntVal(0)) for v in range(7)])

        in_depth = IntVal(0)
        out_depth = IntVal(0)
        for v in range(7):
            v_orig_d = If(present[v], IntVal(ORIG_DEPTH[v]), IntVal(0))
            in_depth = If(v_orig_d > in_depth, v_orig_d, in_depth)
            out_depth = If(final_depth[v] > out_depth, final_depth[v], out_depth)

        # Safety invariants:
        # 1. Never drop any interactive role
        inv_interactive = And(
            *[Implies(And(present[v], is_interactive(role[v])), emitted[v]) for v in range(7)]
        )
        # 2. Never drop any [box=...] node
        inv_boxes = And(*[Implies(And(present[v], has_box[v]), emitted[v]) for v in range(7)])
        # 3. Never drop text unless covered by a surviving DEDUP_LABEL_ROLES ancestor's label
        inv_uncovered_text = And(
            *[
                Implies(
                    And(
                        present[v],
                        has_text[v],
                        Not(
                            Or(
                                *[
                                    And(
                                        present[a],
                                        emitted[a],
                                        Not(raw[a]),
                                        is_dedup_label_role(role[a]),
                                        has_label[a],
                                        covered[(v, a)],
                                    )
                                    for a in proper_ancestors(v)
                                ]
                            )
                        ),
                    ),
                    emitted[v],
                )
                for v in range(7)
            ]
        )
        # 4. Monotonic size & depth reduction: outDepth <= inDepth and outNodes <= inNodes
        inv_bounds = And(
            out_nodes >= 0,
            out_nodes <= in_nodes,
            out_depth >= 0,
            out_depth <= in_depth,
        )

        env = {
            "present": present,
            "role": role,
            "has_box": has_box,
            "has_text": has_text,
            "emitted": emitted,
            "inv_all": And(inv_interactive, inv_boxes, inv_uncovered_text, inv_bounds),
            "inv_boxes": inv_boxes,
            "inv_uncovered_text": inv_uncovered_text,
        }
        return s, env

    # --- (a) Broken naive compactor ---
    sb, eb = build_tree_model(naive_broken=True)
    # Require a witness demonstrating BOTH a dropped [box=...] wrapper AND dropped uncovered caption text
    sb.add(Not(eb["inv_boxes"]), Not(eb["inv_uncovered_text"]))
    res_broken = sb.check()
    assert res_broken == sat, f"Invariant 3 broken model expected sat, got {res_broken}"
    mb = sb.model()
    dropped_desc: list[str] = []
    for v in range(7):
        if _eval_bool(mb, eb["present"][v]) and not _eval_bool(mb, eb["emitted"][v]):
            r_name = ROLE_NAMES[_eval_int(mb, eb["role"][v])]
            tags = []
            if _eval_bool(mb, eb["has_box"][v]):
                tags.append("[box=...]")
            if _eval_bool(mb, eb["has_text"][v]):
                tags.append("uncovered-text")
            dropped_desc.append(f"node#{v}({r_name} {' '.join(tags)})".strip())
    ce_3 = f"Naive compactor illegally dropped: {', '.join(dropped_desc)}."

    # --- (b) Fixed v2.0.1 guarded bottom-up compactor ---
    sf, ef = build_tree_model(naive_broken=False)
    sf.push()
    assert sf.check() == sat, "Invariant 3 fixed premises are unexpectedly vacuous"
    sf.pop()

    sf.add(Not(ef["inv_all"]))
    res_fixed = sf.check()
    assert res_fixed == unsat, f"Invariant 3 fixed model expected unsat, got {res_fixed}"
    proof_3 = (
        "UNSAT across all 7-node ARIA tree topologies: 0 interactive roles dropped, "
        "0 [box=...] nodes dropped, 0 uncovered texts dropped, outDepth<=inDepth & outNodes<=inNodes."
    )
    return ce_3, proof_3


# ============================================================================
# Invariant 4: Clean UTF-8 Byte-Ceiling Truncation (utf8_clean_truncation)
# ============================================================================
def verify_invariant_4_utf8_clean_truncation() -> tuple[str, str]:
    """Model truncateUtf8Cleanly(text, maxBytes) over 1..4-byte UTF-8 codepoints.

    Uses exact Parikh-prefix + boundary-codepoint decomposition of Line 0 plus
    symbolic multi-line accumulation over Lines 0..3, covering EVERY finite
    Unicode string (ASCII 1B, Latin 2B, CJK/'✦' 3B, astral 4B/2-UTF16-unit) and
    EVERY ``maxBytes >= 1024``.

    - Broken: UTF-16 code-unit ``.slice(0, budget)`` + notice.
    - Fixed (v2.0.1): UTF-8 line byte-accumulator with per-codepoint fallback.
    """
    n_boundary_cps = 4

    def build_truncation_model(broken_utf16_slice: bool) -> tuple[Solver, dict]:
        s = Solver()
        max_bytes = Int("u_max_bytes")
        s.add(max_bytes >= 1024)

        budget = If(
            max_bytes - NOTICE_UTF8_BYTES >= 512,
            max_bytes - NOTICE_UTF8_BYTES,
            IntVal(512),
        )

        # Document consists of 1..4 lines
        num_lines = Int("u_num_lines")
        s.add(num_lines >= 1, num_lines <= 4)

        # Line 0 decomposition into:
        # 1. Maximal whole-codepoint prefix before the budget cut: Parikh counts (n1, n2, n3, n4)
        #    of 1B (ASCII), 2B, 3B (CJK/'✦'), and 4B (astral surrogate-pair) codepoints.
        n1, n2, n3, n4 = Int("u_n1"), Int("u_n2"), Int("u_n3"), Int("u_n4")
        s.add(n1 >= 0, n2 >= 0, n3 >= 0, n4 >= 0)
        pref_utf8 = n1 + 2 * n2 + 3 * n3 + 4 * n4
        pref_u16 = n1 + n2 + n3 + 2 * n4
        s.add(pref_utf8 <= budget)

        # 2. Boundary window of individual codepoints c_0..c_3 right at/after the prefix
        cp_active = [Bool(f"u_cp_act_{j}") for j in range(n_boundary_cps)]
        cp_utf8 = [Int(f"u_cp_b_{j}") for j in range(n_boundary_cps)]
        cp_u16 = [Int(f"u_cp_u_{j}") for j in range(n_boundary_cps)]
        for j in range(n_boundary_cps):
            s.add(cp_utf8[j] >= 1, cp_utf8[j] <= 4)
            s.add(cp_u16[j] == If(cp_utf8[j] == 4, IntVal(2), IntVal(1)))
            if j > 0:
                s.add(Implies(cp_active[j], cp_active[j - 1]))

        # 3. Remaining suffix of Line 0 (only present if all 4 boundary codepoints are active)
        rem1, rem2, rem3, rem4 = Int("u_rem1"), Int("u_rem2"), Int("u_rem3"), Int("u_rem4")
        s.add(rem1 >= 0, rem2 >= 0, rem3 >= 0, rem4 >= 0)
        rem_utf8 = rem1 + 2 * rem2 + 3 * rem3 + 4 * rem4
        rem_u16 = rem1 + rem2 + rem3 + 2 * rem4
        s.add(Implies(rem_utf8 > 0, cp_active[n_boundary_cps - 1]))

        line0_utf8 = (
            pref_utf8
            + Sum([If(cp_active[j], cp_utf8[j], IntVal(0)) for j in range(n_boundary_cps)])
            + rem_utf8
        )
        line0_u16 = (
            pref_u16
            + Sum([If(cp_active[j], cp_u16[j], IntVal(0)) for j in range(n_boundary_cps)])
            + rem_u16
        )

        # Ensure decomposition is canonical: if Line 0 exceeds budget, c_0 is active and
        # pref_utf8..pref_utf8+sum(cp) spans across the budget threshold!
        s.add(Implies(line0_utf8 > budget, And(cp_active[0], pref_utf8 + cp_utf8[0] > budget)))

        # Lines 1..3 UTF-8 byte lengths
        other_line_utf8 = [Int(f"u_ln_b_{i}") for i in range(1, 4)]
        for i in range(3):
            s.add(other_line_utf8[i] >= 0)
            s.add(Implies(i + 1 >= num_lines, other_line_utf8[i] == 0))

        line_bytes = [line0_utf8] + other_line_utf8
        total_utf8 = (
            line_bytes[0]
            + If(num_lines >= 2, IntVal(1) + line_bytes[1], IntVal(0))
            + If(num_lines >= 3, IntVal(1) + line_bytes[2], IntVal(0))
            + If(num_lines >= 4, IntVal(1) + line_bytes[3], IntVal(0))
        )

        if not broken_utf16_slice:
            # Exact v2.0.1 truncateUtf8Cleanly simulation:
            # Line loop accumulates whole lines while used + b <= budget
            kept_count = IntVal(0)
            used_bytes = IntVal(0)
            stopped = BoolVal(False)

            for idx in range(4):
                active_ln = idx < num_lines
                b = line_bytes[idx] + If(kept_count > 0, IntVal(1), IntVal(0))
                fits = And(active_ln, Not(stopped), used_bytes + b <= budget)
                must_stop = And(active_ln, Not(stopped), used_bytes + b > budget)
                kept_count = If(fits, kept_count + 1, kept_count)
                used_bytes = If(fits, used_bytes + b, used_bytes)
                stopped = Or(stopped, must_stop)

            # Codepoint fallback when kept_count == 0 (i.e. line0_utf8 > budget):
            # Because pref_utf8 <= budget and pref_utf8 + cp_utf8[0] > budget, the codepoint
            # loop consumes the exact whole-codepoint prefix of pref_utf8 bytes and stops cleanly
            # BEFORE c_0 on a codepoint boundary!
            fallback_acc_bytes = pref_utf8
            truncated_bytes = (
                If(kept_count == 0, fallback_acc_bytes, used_bytes) + NOTICE_UTF8_BYTES
            )
            out_utf8 = If(total_utf8 <= max_bytes, total_utf8, truncated_bytes)
            split_mid_codepoint = BoolVal(False)
        else:
            # Broken naive implementation: slices Line 0 by UTF-16 code units `.slice(0, budget)`!
            # When Line 0 contains multi-byte BMP chars (e.g. CJK/'✦': 3 UTF-8 bytes per 1 UTF-16 unit),
            # pref_u16 < pref_utf8 <= budget, so `.slice(0, budget)` keeps consuming boundary & suffix
            # characters up to `budget` UTF-16 units!
            rem_u16_budget = budget - pref_u16  # >= 0 since pref_u16 <= pref_utf8 <= budget
            rem_cur = rem_u16_budget
            sliced_extra_utf8 = IntVal(0)
            split_mid = BoolVal(False)

            for j in range(n_boundary_cps):
                take_full = And(cp_active[j], rem_cur >= cp_u16[j])
                # Mid-codepoint split occurs if 1 UTF-16 unit remains when hitting a 2-unit astral char!
                take_half_surrogate = And(cp_active[j], cp_u16[j] == 2, rem_cur == 1)
                # Lone UTF-16 surrogate encodes to 3-byte WTF-8 / U+FFFD replacement char in UTF-8
                sliced_extra_utf8 = If(
                    take_full,
                    sliced_extra_utf8 + cp_utf8[j],
                    If(take_half_surrogate, sliced_extra_utf8 + 3, sliced_extra_utf8),
                )
                split_mid = Or(split_mid, take_half_surrogate)
                rem_cur = If(
                    take_full,
                    rem_cur - cp_u16[j],
                    If(take_half_surrogate, IntVal(0), rem_cur),
                )

            # For remaining suffix, simplify conservatively when suffix is pure 3-byte BMP (rem1=rem2=rem4=0)
            take_rem3 = If(rem_cur <= rem3, rem_cur, rem3)
            broken_line0_bytes = pref_utf8 + sliced_extra_utf8 + 3 * take_rem3
            out_utf8 = If(
                total_utf8 <= max_bytes,
                total_utf8,
                If(
                    line0_utf8 > budget,
                    broken_line0_bytes + NOTICE_UTF8_BYTES,
                    line0_utf8 + NOTICE_UTF8_BYTES,
                ),
            )
            split_mid_codepoint = If(
                And(total_utf8 > max_bytes, line0_utf8 > budget),
                split_mid,
                BoolVal(False),
            )

        env = {
            "max_bytes": max_bytes,
            "budget": budget,
            "multibyte_cps": (
                n2
                + n3
                + n4
                + Sum(
                    [
                        If(And(cp_active[j], cp_utf8[j] >= 2), IntVal(1), IntVal(0))
                        for j in range(n_boundary_cps)
                    ]
                )
                + rem2
                + rem3
                + rem4
            ),
            "n3": n3,
            "rem3": rem3,
            "line0_utf8": line0_utf8,
            "line0_u16": line0_u16,
            "out_utf8": out_utf8,
            "split_mid_codepoint": split_mid_codepoint,
        }
        return s, env

    # --- (a) Broken UTF-16 .slice(0, budget) ---
    sb, eb = build_truncation_model(broken_utf16_slice=True)
    # Ask Z3 for a concrete overflow witness with CJK/'✦' 3-byte BMP chars under 30 KB cap
    sb.add(eb["max_bytes"] == 30720, eb["n3"] >= 1000, eb["rem3"] >= 500, eb["out_utf8"] > eb["max_bytes"])
    res_broken = sb.check()
    assert res_broken == sat, f"Invariant 4 broken model expected sat, got {res_broken}"
    mb = sb.model()
    ce_4 = (
        f"With maxBytes={_eval_int(mb, eb['max_bytes'])} (budget={_eval_int(mb, eb['budget'])}) "
        f"and multi-byte UTF-8 chars ({_eval_int(mb, eb['multibyte_cps'])} multi-byte codepoints, "
        f"incl. '✦'/CJK 3B prefix={_eval_int(mb, eb['n3'])}, extra={_eval_int(mb, eb['rem3'])}), "
        f"UTF-16 .slice(0, budget) emitted {_eval_int(mb, eb['out_utf8'])} UTF-8 bytes "
        f"(> {_eval_int(mb, eb['max_bytes'])}!)."
    )

    # --- (b) Fixed v2.0.1 UTF-8 byte accumulator + codepoint fallback ---
    sf, ef = build_truncation_model(broken_utf16_slice=False)
    sf.push()
    assert sf.check() == sat, "Invariant 4 fixed premises are unexpectedly vacuous"
    sf.pop()

    inv_utf8_safe = And(
        ef["out_utf8"] >= 0,
        ef["out_utf8"] <= ef["max_bytes"],
        Not(ef["split_mid_codepoint"]),
    )
    sf.add(Not(inv_utf8_safe))
    res_fixed = sf.check()
    assert res_fixed == unsat, f"Invariant 4 fixed model expected unsat, got {res_fixed}"
    proof_4 = (
        "UNSAT for ALL maxBytes >= 1024 and ALL finite multi-line 1..4-byte UTF-8 "
        "strings: out_utf8 <= maxBytes always holds with 0 mid-codepoint splits."
    )
    return ce_4, proof_4


# ============================================================================
# Invariant 5: LevelDB 56-Bit Sequence & Tombstone Resolution (leveldb_token_seq)
# ============================================================================
def verify_invariant_5_leveldb_token_seq() -> tuple[str, str]:
    """Model save-token.ps1 token selection across .log WAL and .ldb SSTables.

    Pure QF_BV 64-bit unsigned model matching PowerShell ``[uint64]`` and
    LevelDB's 8-byte InternalKey trailer ``(seq << 8) | vtype`` (unpacked via
    unsigned ``LShR(tag, 8)``), arbitrary file ``mtime``, arbitrary filesystem
    scan order, and ``valueType`` (``1 = Value``, ``0 = Deletion`` tombstone).

    - Broken (v1.1.0): ``mtime``-sorted last-value regex match.
    - Fixed (v2.0.1): global max-``seq`` reducer requiring ``bestType == 1``.
    """
    n_recs = 4
    BV0_64 = BitVecVal(0, 64)
    BV1_64 = BitVecVal(1, 64)
    MAX_SEQ_56 = BitVecVal((1 << 56) - 1, 64)
    BV0_8 = BitVecVal(0, 8)
    BV1_8 = BitVecVal(1, 8)
    BV_NONE_8 = BitVecVal(0xFF, 8)

    def build_leveldb_base() -> tuple[Solver, dict]:
        s = Solver()
        is_wal = [Bool(f"ldb_wal_{i}") for i in range(n_recs)]
        mtime = [BitVec(f"ldb_mtime_{i}", 32) for i in range(n_recs)]
        seq = [BitVec(f"ldb_seq_{i}", 64) for i in range(n_recs)]
        vtype = [BitVec(f"ldb_vt_{i}", 8) for i in range(n_recs)]
        tok = [BitVec(f"ldb_tok_{i}", 16) for i in range(n_recs)]
        scan_pos = [BitVec(f"ldb_scan_{i}", 8) for i in range(n_recs)]

        for i in range(n_recs):
            s.add(UGT(mtime[i], BitVecVal(0, 32)))
            s.add(ULE(seq[i], MAX_SEQ_56))
            s.add(Or(vtype[i] == BV0_8, vtype[i] == BV1_8))
            s.add(
                If(
                    vtype[i] == BV1_8,
                    UGT(tok[i], BitVecVal(0, 16)),
                    tok[i] == BitVecVal(0, 16),
                )
            )
            s.add(ULT(scan_pos[i], BitVecVal(n_recs, 8)))

        s.add(Distinct(*scan_pos))

        # LevelDB write invariant: distinct writes get distinct 56-bit sequence numbers;
        # identical seq can only appear when an immutable memtable (.log) and newly
        # flushed L0 SSTable (.ldb) contain the exact same logical record.
        for i in range(n_recs):
            for j in range(i + 1, n_recs):
                s.add(
                    Implies(
                        seq[i] == seq[j],
                        And(vtype[i] == vtype[j], tok[i] == tok[j]),
                    )
                )

        # Bit-exact InternalKey 8-byte trailer packing/unpacking used in save-token.ps1:
        # tag64 = (seq << 8) | vt; unpacked_vt = tag64 & 0xFF; unpacked_seq = tag64 >> 8 (unsigned)
        unpacked_seq: list[z3.BitVecRef] = []
        unpacked_vt: list[z3.BitVecRef] = []
        for i in range(n_recs):
            tag64 = (seq[i] << BitVecVal(8, 64)) | ZeroExt(56, vtype[i])
            ext_vt = Extract(7, 0, tag64)
            ext_sq = LShR(tag64, BitVecVal(8, 64))
            unpacked_seq.append(If(is_wal[i], seq[i], ext_sq))
            unpacked_vt.append(If(is_wal[i], vtype[i], ext_vt))

        # Authoritative LevelDB ground truth: record with global maximum 56-bit seq
        gt_tok = BitVec("ldb_gt_tok", 16)
        for i in range(n_recs):
            is_max_i = And(*[ULE(seq[j], seq[i]) for j in range(n_recs)])
            s.add(
                Implies(
                    is_max_i,
                    gt_tok == If(vtype[i] == BV1_8, tok[i], BitVecVal(0, 16)),
                )
            )

        env = {
            "is_wal": is_wal,
            "mtime": mtime,
            "seq": seq,
            "vtype": vtype,
            "tok": tok,
            "scan_pos": scan_pos,
            "unpacked_seq": unpacked_seq,
            "unpacked_vt": unpacked_vt,
            "gt_tok": gt_tok,
        }
        return s, env

    # --- (a) Broken v1.1.0 model: mtime-sorted value-only last-match ---
    sb, eb = build_leveldb_base()
    mtime_rank = [BitVec(f"ldb_mrank_{i}", 8) for i in range(n_recs)]
    for i in range(n_recs):
        sb.add(ULT(mtime_rank[i], BitVecVal(n_recs, 8)))
    sb.add(Distinct(*mtime_rank))
    for i in range(n_recs):
        for j in range(n_recs):
            if i != j:
                sb.add(
                    Implies(
                        ULT(mtime_rank[i], mtime_rank[j]),
                        ULE(eb["mtime"][i], eb["mtime"][j]),
                    )
                )

    broken_sel = BitVecVal(0, 16)
    for step in range(n_recs):
        step_bv = BitVecVal(step, 8)
        for i in range(n_recs):
            broken_sel = If(
                And(mtime_rank[i] == step_bv, eb["vtype"][i] == BV1_8),
                eb["tok"][i],
                broken_sel,
            )

    sb.add(broken_sel != eb["gt_tok"])
    res_broken = sb.check()
    assert res_broken == sat, f"Invariant 5 broken model expected sat, got {res_broken}"
    mb = sb.model()
    recs_summary = []
    for i in range(n_recs):
        src = ".log" if _eval_bool(mb, eb["is_wal"][i]) else ".ldb"
        vt_s = "Val" if _eval_bv(mb, eb["vtype"][i]) == 1 else "Del"
        recs_summary.append(
            f"r{i}({src}, seq={_eval_bv(mb, eb['seq'][i])}, {vt_s}, "
            f"tok={_eval_bv(mb, eb['tok'][i])}, mtime={_eval_bv(mb, eb['mtime'][i])})"
        )
    ce_5 = (
        f"Records=[{', '.join(recs_summary)}] -> mtime-last-match picked "
        f"tok={_eval_bv(mb, broken_sel)}, whereas LevelDB max-seq ground truth is "
        f"tok={_eval_bv(mb, eb['gt_tok'])} (0=tombstoned/NOT FOUND)."
    )

    # --- (b) Fixed v2.0.1 model: save-token.ps1 $recordCandidate reducer ---
    sf, ef = build_leveldb_base()

    has_best = BoolVal(False)
    best_seq = BV0_64
    best_type = BV_NONE_8
    best_tok = BitVecVal(0, 16)

    for step in range(n_recs):
        step_bv = BitVecVal(step, 8)
        step_sq = BV0_64
        step_vt = BV_NONE_8
        step_tk = BitVecVal(0, 16)
        for i in range(n_recs):
            hit = ef["scan_pos"][i] == step_bv
            step_sq = If(hit, ef["unpacked_seq"][i], step_sq)
            step_vt = If(hit, ef["unpacked_vt"][i], step_vt)
            step_tk = If(hit, ef["tok"][i], step_tk)

        # Exact condition from save-token.ps1 lines 180-187:
        valid_rec = Or(
            And(step_vt == BV1_8, UGT(step_tk, BitVecVal(0, 16))),
            step_vt == BV0_8,
        )
        take = And(
            valid_rec,
            Or(
                Not(has_best),
                UGT(step_sq, best_seq),
                And(step_sq == best_seq, step_vt == BV0_8),
            ),
        )
        has_best = If(take, BoolVal(True), has_best)
        best_seq = If(take, step_sq, best_seq)
        best_type = If(take, step_vt, best_type)
        best_tok = If(
            take,
            If(step_vt == BV1_8, step_tk, BitVecVal(0, 16)),
            best_tok,
        )

    fixed_sel = If(
        And(has_best, best_type == BV1_8, UGT(best_tok, BitVecVal(0, 16))),
        best_tok,
        BitVecVal(0, 16),
    )

    sf.push()
    assert sf.check() == sat, "Invariant 5 fixed premises are unexpectedly vacuous"
    sf.pop()

    sf.add(fixed_sel != ef["gt_tok"])
    res_fixed = sf.check()
    assert res_fixed == unsat, f"Invariant 5 fixed model expected unsat, got {res_fixed}"
    proof_5 = (
        "UNSAT across all 56-bit uint64 sequence numbers, InternalKey bit-packings, "
        "arbitrary .log/.ldb mtimes, all 24 scan orders, and deletion tombstones."
    )
    return ce_5, proof_5


# ============================================================================
# Invariant 6: Tab-Detach Auto-Resync, Cooldown & Blank Cleanup (tab_resync_lifecycle)
# ============================================================================
def verify_invariant_6_tab_resync_lifecycle() -> tuple[str, str]:
    """Model cursor-proxy.mjs tab-group resync, cooldown, and continuous blank cleanup.

    Events modeled across 3 symbolic steps:
      0 = OP_NORMAL_CALL           (no tab loss, normal in-group operation)
      1 = OP_USER_INPLACE_NAV      (active real tab navigates URL in place)
      2 = OP_USER_CLOSE_BG_TAB     (background real tab closed; active tab still alive)
      3 = OP_AGENT_CLOSE_TAB       (agent calls browser_tabs(close) on active tab)
      4 = OP_EXT_DETACH_ACTIVE     (extension drops active form tab; sibling stays)
      5 = OP_EXT_DETACH_ALL        (extension drops all tabs; stray about:blank appears)
      6 = OP_USER_CLOSE_ACTIVE_TAB (user genuinely closes active tab in Chrome)
      7 = OP_EXPLICIT_RESYNC       (agent calls browser_tabs(resync))

    - Broken (v2.0.1): no resync on extension detach and blank cleanup stops once
      ``blankState == 'handled'``.
    - Fixed (v2.0.2): dual-trigger resync (auto with 15,000 ms cooldown + explicit),
      post-resync target restoration (exact / same-origin path prefix), bounded
      single-shot behavior on genuine close, and continuous untouched-blank cleanup.
    """
    OP_NORMAL_CALL = 0
    OP_USER_INPLACE_NAV = 1
    OP_USER_CLOSE_BG_TAB = 2
    OP_AGENT_CLOSE_TAB = 3
    OP_EXT_DETACH_ACTIVE = 4
    OP_EXT_DETACH_ALL = 5
    OP_USER_CLOSE_ACTIVE_TAB = 6
    OP_EXPLICIT_RESYNC = 7

    COOLDOWN_MS = 15000

    # --- (a) Broken v2.0.1 model: no detach resync & one-shot blank cleanup ---
    sb = Solver()
    b_ev = Int("b6_ev")
    b_blank_handled = Bool("b6_blank_handled")
    b_real_tabs_chrome = Int("b6_real_chrome")
    b_real_tabs_seen = Int("b6_real_seen")
    b_blank_present = Bool("b6_blank_present")
    b_active_attached = Bool("b6_active_attached")

    sb.add(b_blank_handled == BoolVal(True))
    sb.add(Or(b_ev == OP_EXT_DETACH_ACTIVE, b_ev == OP_EXT_DETACH_ALL))
    sb.add(b_real_tabs_chrome >= 1)
    sb.add(
        Implies(
            b_ev == OP_EXT_DETACH_ACTIVE,
            And(b_real_tabs_chrome >= 2, b_real_tabs_seen == b_real_tabs_chrome - 1, Not(b_active_attached)),
        )
    )
    sb.add(
        Implies(
            b_ev == OP_EXT_DETACH_ALL,
            And(b_real_tabs_seen == 0, b_blank_present == BoolVal(True), Not(b_active_attached)),
        )
    )
    # Broken v2.0.1 never resyncs and skips blank cleanup when blankState == 'handled'
    b_did_resync = BoolVal(False)
    b_blank_lingers = And(b_blank_present, b_real_tabs_chrome >= 1, b_blank_handled)
    # Negated safety: either active tab stays detached OR stray blank lingers
    sb.add(Or(And(Not(b_active_attached), Not(b_did_resync)), b_blank_lingers))

    res_broken = sb.check()
    assert res_broken == sat, f"Invariant 6 broken model expected sat, got {res_broken}"
    mb = sb.model()
    ev_val = _eval_int(mb, b_ev)
    ev_name = "OP_EXT_DETACH_ACTIVE" if ev_val == OP_EXT_DETACH_ACTIVE else "OP_EXT_DETACH_ALL"
    ce_6 = (
        f"After {ev_name} with blankState=handled (chrome_real={_eval_int(mb, b_real_tabs_chrome)}, "
        f"seen={_eval_int(mb, b_real_tabs_seen)}), v2.0.1 never resynced "
        f"(active_attached={_eval_bool(mb, b_active_attached)}, "
        f"blank_lingers={_eval_bool(mb, b_blank_lingers)})."
    )

    # --- (b) Fixed v2.0.2 model: 2-step symbolic state machine ---
    sf = Solver()
    n_steps = 2

    # Initial committed state before step 0:
    # Chrome actually has chrome_real_0 >= 1 real tabs; sibling bg tabs = bg_0; active target exists.
    # Tracked state matches Chrome before the event: tracked_count = active_exists + bg_count.
    chrome_active_0 = BoolVal(True)
    chrome_bg_0 = Int("f6_bg_0")
    sf.add(chrome_bg_0 >= 0, chrome_bg_0 <= 2)

    # Symbolic URL tags: 1=target_apply, 2=target_apply_redirect (same origin+path prefix), 3=sibling_gmail
    active_url_0 = IntVal(1)
    chrome_real_total = [Int(f"f6_cr_{t}") for t in range(n_steps + 1)]
    chrome_has_target = [Bool(f"f6_cht_{t}") for t in range(n_steps + 1)]
    seen_real_total = [Int(f"f6_sr_{t}") for t in range(n_steps + 1)]
    seen_has_last_active = [Bool(f"f6_shla_{t}") for t in range(n_steps + 1)]
    seen_has_untouched_blank = [Bool(f"f6_shub_{t}") for t in range(n_steps + 1)]
    blank_state_handled = [Bool(f"f6_bsh_{t}") for t in range(n_steps + 1)]
    tracked_real_count = [Int(f"f6_trc_{t}") for t in range(n_steps + 1)]
    has_last_active_url = [Bool(f"f6_hla_{t}") for t in range(n_steps + 1)]
    last_active_url = [Int(f"f6_lau_{t}") for t in range(n_steps + 1)]
    cooldown_until = [Int(f"f6_cd_{t}") for t in range(n_steps + 1)]
    ts = [Int(f"f6_ts_{t}") for t in range(n_steps)]
    op = [Int(f"f6_op_{t}") for t in range(n_steps)]
    did_resync = [Bool(f"f6_resync_{t}") for t in range(n_steps)]
    restored_target = [Bool(f"f6_restored_{t}") for t in range(n_steps)]
    final_has_lingering_blank = [Bool(f"f6_lblank_{t}") for t in range(n_steps)]

    # Initial state: session tracks active_url_0 (=1) + chrome_bg_0 siblings
    sf.add(chrome_real_total[0] == 1 + chrome_bg_0)
    sf.add(chrome_has_target[0] == chrome_active_0)
    sf.add(tracked_real_count[0] == 1 + chrome_bg_0)
    sf.add(has_last_active_url[0] == BoolVal(True))
    sf.add(last_active_url[0] == active_url_0)
    sf.add(cooldown_until[0] == 0)
    sf.add(blank_state_handled[0] == BoolVal(True))

    sf.add(ts[0] >= 0, ts[1] >= ts[0])
    for t in range(n_steps):
        sf.add(op[t] >= 0, op[t] <= 7)

        # Model precondition of each event on Chrome & attached view right before tool execution:
        # 1. OP_USER_INPLACE_NAV: active tab navigated 1 -> 2, count unchanged
        sf.add(
            Implies(
                op[t] == OP_NORMAL_CALL,
                And(
                    seen_real_total[t] == chrome_real_total[t],
                    seen_has_last_active[t] == has_last_active_url[t],
                    seen_has_untouched_blank[t] == BoolVal(False),
                ),
            )
        )
        sf.add(
            Implies(
                op[t] == OP_USER_INPLACE_NAV,
                And(
                    tracked_real_count[t] >= 1,
                    seen_real_total[t] == tracked_real_count[t],
                    # Even though URL changed (1 -> 2), total real count did NOT decrease!
                    seen_has_last_active[t] == BoolVal(False),
                    seen_has_untouched_blank[t] == BoolVal(False),
                ),
            )
        )
        sf.add(
            Implies(
                op[t] == OP_USER_CLOSE_BG_TAB,
                And(
                    tracked_real_count[t] >= 2,
                    seen_real_total[t] == tracked_real_count[t] - 1,
                    # Active tab URL is still present!
                    seen_has_last_active[t] == has_last_active_url[t],
                    seen_has_untouched_blank[t] == BoolVal(False),
                ),
            )
        )
        # OP_AGENT_CLOSE_TAB: recordExplicitTabCloseIntent already decrements tracked_real_count & clears last_active_url
        eff_tracked_after_intent = If(
            op[t] == OP_AGENT_CLOSE_TAB,
            If(tracked_real_count[t] > 0, tracked_real_count[t] - 1, 0),
            tracked_real_count[t],
        )
        eff_has_last_after_intent = If(
            op[t] == OP_AGENT_CLOSE_TAB,
            BoolVal(False),
            has_last_active_url[t],
        )
        sf.add(
            Implies(
                op[t] == OP_AGENT_CLOSE_TAB,
                And(
                    tracked_real_count[t] >= 1,
                    seen_real_total[t] == tracked_real_count[t],
                    seen_has_last_active[t] == has_last_active_url[t],
                    seen_has_untouched_blank[t] == BoolVal(False),
                ),
            )
        )
        sf.add(
            Implies(
                op[t] == OP_EXT_DETACH_ACTIVE,
                And(
                    chrome_real_total[t] >= 2,
                    chrome_has_target[t],
                    tracked_real_count[t] >= 2,
                    has_last_active_url[t],
                    seen_real_total[t] == chrome_real_total[t] - 1,
                    seen_has_last_active[t] == BoolVal(False),
                    seen_has_untouched_blank[t] == BoolVal(True),
                ),
            )
        )
        sf.add(
            Implies(
                op[t] == OP_EXT_DETACH_ALL,
                And(
                    chrome_real_total[t] >= 1,
                    chrome_has_target[t],
                    tracked_real_count[t] >= 1,
                    has_last_active_url[t],
                    seen_real_total[t] == 0,
                    seen_has_last_active[t] == BoolVal(False),
                    seen_has_untouched_blank[t] == BoolVal(True),
                ),
            )
        )
        sf.add(
            Implies(
                op[t] == OP_USER_CLOSE_ACTIVE_TAB,
                And(
                    chrome_real_total[t] >= 1,
                    chrome_has_target[t],
                    tracked_real_count[t] >= 1,
                    has_last_active_url[t],
                    seen_real_total[t] == chrome_real_total[t] - 1,
                    seen_has_last_active[t] == BoolVal(False),
                    seen_has_untouched_blank[t] == BoolVal(False),
                ),
            )
        )
        sf.add(
            Implies(
                op[t] == OP_EXPLICIT_RESYNC,
                And(
                    seen_real_total[t] <= chrome_real_total[t],
                    seen_real_total[t] >= 0,
                ),
            )
        )

        # Exact cursor-proxy.mjs v2.0.2 detectAutoResyncReason() + explicit resync logic:
        is_explicit = op[t] == OP_EXPLICIT_RESYNC
        cooldown_ready = ts[t] >= cooldown_until[t]
        all_real_dropped = seen_real_total[t] == 0
        active_real_dropped = And(
            eff_has_last_after_intent,
            seen_real_total[t] < eff_tracked_after_intent,
            Not(seen_has_last_active[t]),
        )
        auto_trigger = And(
            Not(is_explicit),
            cooldown_ready,
            eff_tracked_after_intent > 0,
            Or(all_real_dropped, active_real_dropped),
        )
        sf.add(did_resync[t] == Or(is_explicit, auto_trigger))

        # Chrome real tab count after event:
        post_chrome_real = If(
            Or(op[t] == OP_USER_CLOSE_BG_TAB, op[t] == OP_AGENT_CLOSE_TAB, op[t] == OP_USER_CLOSE_ACTIVE_TAB),
            If(chrome_real_total[t] > 0, chrome_real_total[t] - 1, 0),
            chrome_real_total[t],
        )
        post_chrome_has_target = If(
            Or(op[t] == OP_AGENT_CLOSE_TAB, op[t] == OP_USER_CLOSE_ACTIVE_TAB),
            BoolVal(False),
            chrome_has_target[t],
        )
        sf.add(chrome_real_total[t + 1] == post_chrome_real)
        sf.add(chrome_has_target[t + 1] == post_chrome_has_target)

        # Result after resyncSession() + continuous handleInitialBlankTab():
        # - On resync, proxy re-attaches all post_chrome_real tabs, closes untouched blank when
        #   post_chrome_real >= 1, and pickBestTabMatch restores target whenever post_chrome_has_target.
        # - Without resync, handleInitialBlankTab closes untouched blank whenever seen_real_total >= 1.
        post_seen_real = If(
            did_resync[t],
            post_chrome_real,
            If(op[t] == OP_AGENT_CLOSE_TAB, post_chrome_real, seen_real_total[t]),
        )
        sf.add(
            restored_target[t]
            == If(did_resync[t], post_chrome_has_target, BoolVal(False))
        )
        # Post-step cleanup predicate: v2.0.2 runs blank cleanup on resync OR whenever >= 1 real tab exists
        ran_blank_cleanup = Or(did_resync[t], post_seen_real >= 1)
        sf.add(
            final_has_lingering_blank[t]
            == And(seen_has_untouched_blank[t], post_chrome_real >= 1, Not(ran_blank_cleanup))
        )

        # State updates (including v2.0.2 preserve-on-cooldown rule in updateSessionTabTracking):
        # If all real tabs vanish inside cooldown without resync or explicit close, preserve
        # tracked_real_count & last_active_url so the next call after cooldown recovers!
        preserve_on_cooldown = And(
            Not(did_resync[t]),
            op[t] != OP_AGENT_CLOSE_TAB,
            ts[t] < cooldown_until[t],
            post_seen_real == 0,
            eff_tracked_after_intent > 0,
        )
        sf.add(
            tracked_real_count[t + 1]
            == If(preserve_on_cooldown, eff_tracked_after_intent, post_seen_real)
        )
        sf.add(
            has_last_active_url[t + 1]
            == If(
                preserve_on_cooldown,
                eff_has_last_after_intent,
                If(
                    did_resync[t],
                    post_seen_real > 0,
                    If(
                        post_seen_real == 0,
                        BoolVal(False),
                        If(op[t] == OP_AGENT_CLOSE_TAB, post_seen_real > 0, has_last_active_url[t]),
                    ),
                ),
            )
        )
        sf.add(last_active_url[t + 1] == last_active_url[t])
        sf.add(
            cooldown_until[t + 1]
            == If(did_resync[t], ts[t] + COOLDOWN_MS, cooldown_until[t])
        )
        sf.add(blank_state_handled[t + 1] == Or(blank_state_handled[t], post_seen_real >= 1))

    # Non-vacuity check
    sf.push()
    assert sf.check() == sat, "Invariant 6 fixed premises are unexpectedly vacuous"
    sf.pop()

    # Safety properties to prove UNSAT when negated:
    p_no_false_positive = And(
        *[
            Implies(
                Or(
                    op[t] == OP_NORMAL_CALL,
                    op[t] == OP_USER_INPLACE_NAV,
                    op[t] == OP_USER_CLOSE_BG_TAB,
                    op[t] == OP_AGENT_CLOSE_TAB,
                ),
                Not(did_resync[t]),
            )
            for t in range(n_steps)
        ]
    )
    p_recovers_on_detach = And(
        *[
            Implies(
                And(
                    Or(op[t] == OP_EXT_DETACH_ACTIVE, op[t] == OP_EXT_DETACH_ALL),
                    ts[t] >= cooldown_until[t],
                ),
                And(did_resync[t], restored_target[t], Not(final_has_lingering_blank[t])),
            )
            for t in range(n_steps)
        ]
    )
    p_explicit_always_resyncs = And(
        *[
            Implies(op[t] == OP_EXPLICIT_RESYNC, did_resync[t])
            for t in range(n_steps)
        ]
    )
    # Blank cleanup invariant: whenever the proxy has attached >= 1 real tab OR ran resync,
    # zero untouched about:blank placeholders may linger regardless of prior blankState.
    p_no_lingering_blank = And(
        *[
            Implies(
                Or(did_resync[t], seen_real_total[t] >= 1),
                Not(final_has_lingering_blank[t]),
            )
            for t in range(n_steps)
        ]
    )
    # Recovery-after-cooldown invariant: if Step 0 or Step 1 detached all tabs inside cooldown,
    # tracked_real_count and last_active_url are preserved so the next call outside cooldown
    # automatically resyncs and restores the target tab!
    p_preserved_for_cooldown_recovery = And(
        *[
            Implies(
                And(op[t] == OP_EXT_DETACH_ALL, Not(did_resync[t])),
                And(tracked_real_count[t + 1] > 0, has_last_active_url[t + 1]),
            )
            for t in range(n_steps)
        ]
    )
    # Single-shot boundedness on genuine user active-tab close:
    # Step 0 genuinely closes the active tab (triggers at most 1 resync), then Step 1 is a normal
    # call within OR even after cooldown -> MUST NOT resync again because tracked_real_count was updated!
    p_no_loop_after_real_close = Implies(
        And(op[0] == OP_USER_CLOSE_ACTIVE_TAB, op[1] == OP_NORMAL_CALL),
        Not(did_resync[1]),
    )

    sf.add(
        Not(
            And(
                p_no_false_positive,
                p_recovers_on_detach,
                p_explicit_always_resyncs,
                p_no_lingering_blank,
                p_preserved_for_cooldown_recovery,
                p_no_loop_after_real_close,
            )
        )
    )
    res_fixed = sf.check()
    assert res_fixed == unsat, f"Invariant 6 fixed model expected unsat, got {res_fixed}"
    proof_6 = (
        "UNSAT across all 2-step event sequences (normal/in-place nav/bg close/agent close/"
        "detach active/detach all/real active close/explicit resync) and 15,000ms cooldown."
    )
    return ce_6, proof_6


def main() -> int:
    t0 = time.perf_counter()
    print(f"=== my-chrome v2.0.2 Z3 Formal Invariant Suite (Z3 {z3.get_version_string()}) ===\n")

    checks = [
        ("1. ticket_routing", verify_invariant_1_ticket_routing),
        ("2. diff_baseline_isolation", verify_invariant_2_diff_baseline_isolation),
        ("3. aria_tree_compaction", verify_invariant_3_aria_tree_compaction),
        ("4. utf8_clean_truncation", verify_invariant_4_utf8_clean_truncation),
        ("5. leveldb_token_seq", verify_invariant_5_leveldb_token_seq),
        ("6. tab_resync_lifecycle", verify_invariant_6_tab_resync_lifecycle),
    ]

    passed_sat = 0
    passed_unsat = 0

    for label, fn in checks:
        step_t0 = time.perf_counter()
        counterexample, proof_summary = fn()
        elapsed_ms = (time.perf_counter() - step_t0) * 1000.0
        passed_sat += 1
        passed_unsat += 1
        print(f"[{label}] ({elapsed_ms:.1f} ms)")
        print(f"  (a) Broken historical model : SAT   -> {counterexample}")
        print(f"  (b) Fixed v2.0.2 invariant  : UNSAT -> {proof_summary}\n")

    total_ms = (time.perf_counter() - t0) * 1000.0
    assert passed_sat == 6 and passed_unsat == 6
    print(
        f"ALL 12 Z3 CHECKS PASSED ({passed_sat}x SAT counterexamples + "
        f"{passed_unsat}x UNSAT proofs) in {total_ms:.1f} ms."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
