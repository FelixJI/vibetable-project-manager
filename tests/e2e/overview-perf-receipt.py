"""Read the active native package and exact synthetic commit in a cold test run."""

import base64
import json
from contextlib import closing
from datetime import datetime
from pathlib import Path
import re
import sqlite3
import sys
from zipfile import ZipFile


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def one(rows, reason):
    require(len(rows) == 1, reason)
    return rows[0]


def owned_data(run):
    repo = Path(__file__).resolve().parents[2]
    require(run.parent == repo / ".ai-flow/runtime/e2e" and re.fullmatch(r"[a-f0-9]{32}", run.name), "Run is outside the owned E2E root")
    seed = read_json(run / "reports-seed.json")
    workspace = seed["workspaceId"]
    require(re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", workspace), "Invalid workspace identity")
    root = run / "local-data/shell/workspaces" / workspace
    require(read_json(root / ".vibetable/workspace.json")["workspaceId"] == workspace, "Readback belongs to another workspace")
    data = root / ".vibetable/data/data.db"
    require(data.is_file() and data.resolve() == data, "Missing exact owned database")
    wal = data.with_suffix(".db-wal")
    require(not wal.exists() or not wal.stat().st_size, "Host database still has a nonempty WAL")
    return seed, workspace, data


def verify_package(run, variant):
    require(variant in ("baseline", "candidate") and not (run / "owner.json").exists()
            and not (run / "local-data/.session.lock").exists(), "Package preflight requires a fresh unstarted clone")
    _, workspace, data = owned_data(run)
    with closing(sqlite3.connect(data.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        installation_id, raw = one(
            db.execute("SELECT id,payload_json FROM vibetable_plugin_records WHERE "
                       "plugin_id='pmvt.project-manager' AND kind='installation' AND item_key='current'").fetchall(),
            "Missing unique active plugin installation",
        )
    installed = json.loads(raw)
    package_key = installed["packageHash"]
    expected_version = read_json(Path(__file__).resolve().parents[2] / "plugin/manifest.json")["version"]
    require(installed["sourceType"] == "package" and installed["status"] == "enabled" and not installed["sourceChanged"]
            and installed["version"] == expected_version
            and re.fullmatch(r"sha256:[0-9a-f]{64}", package_key), "Expected the enabled offline package")
    # Resolve the Host's own package-store key. No local checksum is calculated.
    cache_key = base64.b32encode(bytes.fromhex(package_key.removeprefix("sha256:"))).decode("ascii").lower().rstrip("=")
    package = data.parent / "state/plugin-packages" / (cache_key + ".vtplugin")
    require(package.is_file() and package.resolve() == package, "Installed package archive is missing")
    with ZipFile(package) as archive:
        require(archive.namelist().count("dist/app.js") == 1, "Missing unique installed application asset")
        candidate = b"ov-read-details" in archive.read("dist/app.js")
    require(candidate == (variant == "candidate"), "Actual installed package contradicts the requested variant")
    proof = {"workspaceId": workspace, "variant": variant, "installationId": installation_id,
             "version": installed["version"], "installationRevision": installed["revision"]}
    with (run / "overview-perf-package.json").open("x", encoding="utf-8") as output:
        json.dump(proof, output, indent=2)


def verify(run):
    seed, workspace, data = owned_data(run)
    owner = read_json(run / "owner.json")
    result_file = run / "overview-perf-native-result.json"
    result = read_json(result_file)
    require(owner["driver"] == "detached-save" and owner["port"] > 0 and result["status"] == "pending-overview-save-verification", "Missing successful owned UI sequence")
    require(owner["runId"] == result["runId"] == run.name and owner["workspaceId"] == result["workspaceId"] == workspace, "Readback belongs to another run")
    lock = run / "local-data/.session.lock"
    require(lock.is_file() and lock.resolve() == lock, "Missing exact Host session lock")

    record = seed["ids"]["pkg"]
    table = seed["bindings"]["packages"]["tableId"]
    timing = result["save"]
    request = timing["requestId"]
    require(re.fullmatch(r"[A-Za-z0-9_-]{20,40}", request), "Invalid UI request identity")
    # A live Windows Host holds .session.lock with FileShare.None.
    with lock.open("rb"), closing(sqlite3.connect(data.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        commit, = one(
            db.execute("SELECT committed_at FROM workspace_v2_mutation_receipts "
                       "WHERE workspace_id=? AND kind='plugin.transaction.commit' AND identity=?",
                       (workspace, request)).fetchall(),
            "Missing unique coordinator commit for the native UI request",
        )
        raw, = one(
            db.execute("SELECT payload_json FROM vibetable_plugin_records WHERE "
                       "plugin_id='pmvt.project-manager' AND kind='audit' AND item_key=?",
                       ("transaction:result:" + request,)).fetchall(),
            "Missing unique applied receipt for the native UI request",
        )
        persisted = json.loads(raw)["details"]
        receipt = persisted["receipt"]
        change_set = receipt["changeSetId"]
        require(persisted["workspaceId"] == workspace and persisted["requestId"] == request
                and persisted["installationId"] == result["activePackage"]["installationId"]
                and persisted["status"] == receipt["status"] == "applied" and change_set,
                "Persisted receipt does not match the recorded UI transaction")
        affected = [(row["tableId"], row["recordId"], row["operation"]) for row in receipt["rows"]]
        require(affected == [(table, record, "update")], "Unexpected receipt effects")
        actor, found_table, found_record, operation, old, new, data_revision = one(
            db.execute("SELECT actor_id,table_id,record_id,operation,before_json,after_json,data_revision "
                       "FROM vibetable_audit_events WHERE request_id=? AND change_set_id=?",
                       (request, change_set)).fetchall(),
            "Missing unique scoped field change for the native UI request",
        )
    require((actor, found_table, found_record, operation) == ("pmvt.project-manager", table, record, "update"),
            "Persisted audit effects differ from the exact native plan")
    old_source = one([source for source in result["beforeSave"]["sources"] if source["entity"] == "packages"],
                     "Missing unique package read version before save")
    require(old_source["tableId"] == table and data_revision > int(old_source["dataRevision"]),
            "Applied package revision must advance beyond the pre-save UI read")
    fields = {field["identity"]["fieldId"]: field["identity"]["physicalName"] for field in seed["business"]["packages"]["fields"]}
    bound = seed["bindings"]["packages"]["fields"]
    date = fields[bound["acceptance_date"]]
    evidence = fields[bound["acceptance_evidence"]]
    old, new = json.loads(old), json.loads(new)
    require(old[date] and old[evidence] and new == (old | {date: None, evidence: None}),
            "The transaction must clear exactly the existing synthetic acceptance date and evidence")
    commit_ms = (datetime.fromisoformat(commit) - datetime.fromisoformat(timing["approvedAt"])).total_seconds() * 1000
    require(0 <= commit_ms <= timing["observedAppliedMs"] <= timing["observedUsableMs"],
            "Coordinator commit, UI applied observation and usability are out of order")
    timing.update(hostCommittedAt=commit, hostCommitMs=commit_ms, changeSetId=change_set,
                  affectedSourceDataRevision=data_revision, verifiedClear=True,
                  previousSyntheticAcceptance={"date": old[date], "evidence": old[evidence]})
    result["status"] = "passed-overview-save-perf"
    result_file.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    target = Path(sys.argv[1]).resolve()
    if len(sys.argv) == 3:
        verify_package(target, sys.argv[2])
    else:
        verify(target)
