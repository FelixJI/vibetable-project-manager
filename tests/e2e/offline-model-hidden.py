"""One explicitly authorized hidden-bit fault in a new, exited, zero-row QA fixture.
Never alter bindings, audit, receipts, business rows or integrity manifests.
"""

from __future__ import annotations
import argparse
import copy
import json
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path


def load(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def no_reparse(path: Path, boundary: Path):
    current = path
    while current != boundary:
        if current.is_symlink() or current.is_junction():
            raise ValueError("reparse point forbidden")
        if current == current.parent:
            raise ValueError("outside approved QA root")
        current = current.parent


def inject(repo: Path, run_id: str):
    if not repo.is_absolute() or not re.fullmatch(r"[a-f0-9]{32}", run_id):
        raise ValueError("explicit absolute QA checkout and run UUID required")
    repo = repo.resolve(strict=True)
    run = repo / ".ai-flow/runtime/e2e" / run_id
    no_reparse(run, repo)
    run = run.resolve(strict=True)
    owner, seed, lifecycle = (
        load(run / name)
        for name in (
            "owner.json",
            "model-drift-seed.json",
            "model-drift-exited-lifecycle.json",
        )
    )
    if (
        owner["runRoot"] != str(run)
        or owner["runId"] != run_id
        or owner["phase"] != "model-drift-seed"
    ):
        raise ValueError("run ownership mismatch")
    if (
        lifecycle["status"] != "passed"
        or not lifecycle["hostExited"]
        or lifecycle["remainingRunProcesses"] != 0
        or lifecycle["pid"] != owner["pid"]
        or lifecycle["startedAtUtc"] != owner["startedAtUtc"]
        or lifecycle["approvedRoot"] != str(run)
    ):
        raise ValueError("normal Host exit proof missing")
    if (
        seed["runId"] != run_id
        or seed["pin"] != owner["pin"]
        or seed["pluginId"] != "pmvt.project-manager"
        or seed["rows"] != []
        or seed["registeredRules"] != 0
    ):
        raise ValueError("not the authorized blank tiny fixture")
    workspace = Path(seed["workspaceRoot"])
    if not workspace.is_absolute() or not workspace.is_relative_to(run / "local-data"):
        raise ValueError("workspace escaped this run")
    no_reparse(workspace, repo)
    workspace = workspace.resolve(strict=True)
    if (
        load(workspace / ".vibetable/workspace.json")["workspaceId"]
        != seed["workspaceId"]
        or lifecycle["workspaceId"] != seed["workspaceId"]
    ):
        raise ValueError("workspace UUID changed")
    db_path = workspace / ".vibetable/data/data.db"
    no_reparse(db_path, repo)
    if db_path.stat().st_nlink != 1:
        raise ValueError("database hard links forbidden")
    target = seed["field"]["identity"]
    table_id = seed["initial"]["bindings"]["projects"]["tableId"]
    if seed["initial"]["bindings"]["projects"]["fields"]["owner"] != target["fieldId"]:
        raise ValueError("canonical target mismatch")
    with sqlite3.connect(db_path.as_uri() + "?mode=rw", uri=True) as db:
        db.execute("BEGIN EXCLUSIVE")
        bindings = seed["initial"]["bindings"]
        if (
            len(bindings) != 16
            or len(seed["schemas"]) != 16
            or sum(len(b["fields"]) for b in bindings.values()) != 168
        ):
            raise ValueError("only the complete formal synthetic model may be injected")
        for key, binding in bindings.items():
            physical = db.execute(
                "SELECT c.name, t.data_revision FROM vibetable_tables t JOIN _collections c ON c.id=t.collection_id WHERE t.table_id=?",
                (binding["tableId"],),
            ).fetchall()
            if (
                len(physical) != 1
                or physical[0][1] != 0
                or not re.fullmatch(r"[a-zA-Z0-9_]+", physical[0][0])
            ):
                raise ValueError("formal table identity/revision mismatch")
            if (
                db.execute('SELECT count(*) FROM "' + physical[0][0] + '"').fetchone()[
                    0
                ]
                != 0
            ):
                raise ValueError("every formal model table must be empty")
            known = {f["identity"]["fieldId"] for f in seed["schemas"][key]["fields"]}
            if not set(binding["fields"].values()).issubset(known):
                raise ValueError(
                    "canonical fields differ from the observed formal schema"
                )
        table = db.execute(
            "SELECT collection_id, data_revision FROM vibetable_tables WHERE table_id=?",
            (table_id,),
        ).fetchall()
        if len(table) != 1 or table[0][1] != 0:
            raise ValueError("table identity or zero revision mismatch")
        collection_id = table[0][0]
        collection = db.execute(
            "SELECT name, fields FROM _collections WHERE id=?", (collection_id,)
        ).fetchall()
        if len(collection) != 1:
            raise ValueError("provider collection missing")
        physical_name, raw_fields = collection[0]
        if not re.fullmatch(r"[a-zA-Z0-9_]+", physical_name):
            raise ValueError("unexpected provider identifier")
        count = db.execute('SELECT count(*) FROM "' + physical_name + '"').fetchone()[0]
        rules = db.execute(
            "SELECT count(*) FROM vibetable_plugin_records WHERE kind='audit' AND json_extract(payload_json,'$.eventType')='transaction.rules'"
        ).fetchone()[0]
        if count != 0 or rules != 0:
            raise ValueError("fixture is not zero-row zero-rule")
        before = json.loads(raw_fields)
        after = copy.deepcopy(before)
        matches = [
            f
            for f in after
            if f["id"] == target["providerFieldId"]
            and f["name"] == target["physicalName"]
        ]
        if len(matches) != 1 or matches[0].get("hidden", False):
            raise ValueError("expected unique accessible provider target")
        matches[0]["hidden"] = True
        # Only the explicitly authorized provider hidden flag differs semantically.
        restored = copy.deepcopy(after)
        changed = next(f for f in restored if f["id"] == target["providerFieldId"])
        prior = next(f for f in before if f["id"] == target["providerFieldId"])
        if "hidden" in prior:
            changed["hidden"] = prior["hidden"]
        else:
            del changed["hidden"]
        if restored != before:
            raise ValueError("unexpected metadata change")
        changed_rows = db.execute(
            "UPDATE _collections SET fields=? WHERE id=? AND fields=?",
            (
                json.dumps(after, ensure_ascii=False, separators=(",", ":")),
                collection_id,
                raw_fields,
            ),
        ).rowcount
        if changed_rows != 1 or db.total_changes != 1:
            raise ValueError("only one provider metadata row may change")
        db.commit()
    proof = {
        "contract": "pmvt.formal-offline-hidden.v1",
        "runId": run_id,
        "pin": owner["pin"],
        "workspaceId": seed["workspaceId"],
        "tableId": table_id,
        "changedCanonicalFieldId": target["fieldId"],
        "changedProviderFieldId": target["providerFieldId"],
        "physicalName": target["physicalName"],
        "beforeHidden": False,
        "afterHidden": True,
        "businessRows": count,
        "rules": rules,
        "totalChanges": 1,
        "initialState": "离线故障注入的合成初态",
        "integrityManifestsModified": False,
        "at": datetime.now(timezone.utc).isoformat(),
    }
    (run / "model-drift-injection.json").write_text(
        json.dumps(proof, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(json.dumps(proof, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    args = parser.parse_args()
    inject(args.repo, args.run_id)
