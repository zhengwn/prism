"""Exercise a previous-version upgrade and cold rollback on disposable data."""

from __future__ import annotations

import argparse
import json
import shutil
import tempfile
from datetime import date
from pathlib import Path
from typing import Any

from package_smoke import DEFAULT_BIN, VERSION, fixture, service, sync_fixture

PREVIOUS = "0.9.0"


def snapshot(api: Any) -> dict:
    backup = api("/api/backups", {})
    return json.loads(Path(backup["path"]).read_bytes())["tables"]


def compare(expected: dict, actual: dict) -> None:
    assert expected.keys() == actual.keys()
    for table in expected:
        assert sorted(expected[table]) == sorted(actual[table]), table


def run(binary: Path, previous: Path, previous_version: str = PREVIOUS) -> None:
    with tempfile.TemporaryDirectory(prefix="Prism upgrade ") as tmp, fixture() as port:
        root = Path(tmp)
        profile = root / "profile"
        with service(previous, profile, previous_version) as api:
            sid, iid = sync_fixture(api, port)
            event = api("/api/briefs/" + date.today().isoformat())["events"][0]
            api(
                "/api/events/edit",
                {"action": "split", "eventId": event["eventId"], "itemIds": [iid]},
            )
            api("/api/events/topics", {"topic": "Orion", "following": True})
            api("/api/questions", {"question": "PrismFixture", "sourceId": sid})
            expected = snapshot(api)
            if "knowledge_units" in expected:
                draft = {"itemId": iid, "title": "Before upgrade", "kind": "case",
                         "claim": "Original claim", "quote": "PrismFixture", "problem": "Migration"}
                unit = api("/api/units", draft)
                if "unit_history" in expected:
                    path = "/api/units/" + unit["id"]
                    api(path, {**draft, "revision": 1, "claim": "Human edit", "state": "confirmed"}, "PUT")
                    peer = api("/api/units", {**draft, "claim": "Second claim"})
                    api(path + "/links", {"peer": peer["id"], "relation": "supplement",
                                         "baseRevision": 2, "peerRevision": 1})
            archive = json.loads(Path(api("/api/backups", {})["path"]).read_bytes())
            expected = archive["tables"]
            assert (
                expected["event_edits"]
                and expected["item_tags"]
                and expected["saved_questions"]
            )

        # Copy while every HTTP and MCP process is stopped.
        cold = shutil.copytree(profile / ".prism", root / "cold-copy")
        with service(binary, profile) as api:
            upgraded = {
                "agent_history": [], "agent_proposals": [], "agent_projects": [], "agent_records": [],
                "note_revisions": [], "knowledge_units": [], "unit_links": [], "unit_history": [], **expected,
            }
            compare(upgraded, snapshot(api))
            assert api("/api/items/" + iid)["status"] == "starred"
            assert len(api("/api/items?q=PrismFixture")) == 2
            assert all(api("/api/settings/privacy").values())
            print(f"{previous_version} -> {VERSION}: {len(expected)} original tables and FTS verified")
            # Import the actual old archive after adding current-only data.
            api("/api/notes", {"body": "Only in the upgraded library"})
            api("/api/agents", {"name": "Test", "newProject": "Demo", "mode": "read"})
            preview = api("/api/backups/restore", archive)
            assert preview["checksum"] == archive["sha256"] and len(api("/api/notes")) == 1
            restored = api("/api/backups/restore?confirm=" + preview["checksum"], archive)
            assert json.loads(Path(restored["path"]).read_bytes())["tables"]["note_revisions"]
            assert not api("/api/agents")["grants"]
            compare(upgraded, snapshot(api))
            assert len(api("/api/items?q=PrismFixture")) == 2
            print(f"Imported v{archive['version']} archive: {len(upgraded)} tables, FTS, safety copy and grants OK")

        # Simulate an interrupted install with an unusable DB path on a
        # disposable clone. Neither the original nor the cold copy is mutated.
        failed = root / "failed"
        data = shutil.copytree(cold, failed / ".prism")
        (data / "data.db").rename(data / "interrupted.db")
        (data / "data.db").mkdir()
        try:
            with service(binary, failed):
                raise AssertionError("damaged profile unexpectedly started")
        except RuntimeError as exc:
            if not str(exc).startswith("Sidecar exited"):
                raise
        data.rename(failed / "quarantined")
        shutil.copytree(cold, data)
        with service(previous, failed, previous_version) as api:
            compare(expected, snapshot(api))
            assert api("/api/items/" + iid)["userTags"] == ["迁移"]
            print(f"Expected failed start, restored cold copy under {previous_version}: OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=DEFAULT_BIN)
    parser.add_argument("--previous", type=Path, required=True)
    parser.add_argument("--previous-version", default=PREVIOUS)
    args = parser.parse_args()
    run(args.binary.resolve(), args.previous.resolve(), args.previous_version)
