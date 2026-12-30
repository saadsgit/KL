import datetime as dt
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import load_chunks
import scheduled_collect
from collector import SCHEMA
from feeds import KL_TZ
from scheduled_collect import export_piece, plan, push_outbox


def kl(*args) -> float:
    return dt.datetime(*args, tzinfo=KL_TZ).timestamp()


def test_plan_runs_until_six_minutes_past_the_next_hour():
    start = kl(2026, 12, 31, 10, 0, 40)
    state = plan(start, None)
    assert state["deadline"] == kl(2026, 12, 31, 11, 6)
    assert plan(start + 1800, state) is state  # later calls continue the same run
    assert plan(state["deadline"] + 60, state) is state  # just past the end: same run, reports DONE
    nxt = plan(kl(2026, 12, 31, 12, 0, 30), state)  # a much later call starts a new run
    assert nxt is not state and nxt["deadline"] == kl(2026, 12, 31, 13, 6)


def make_piece(path: Path) -> None:
    db = sqlite3.connect(path)
    db.executescript(SCHEMA)
    t = kl(2026, 12, 31, 8, 0)
    db.executemany(
        "INSERT INTO positions VALUES (?,?,?,?,?,?,?,?,?,?)",
        [
            ("kl", "BUS1", int(t), "trip1", "U3000", 3.1234567891, 101.7000000123, 48.0, 2.499999, t + 20.123),
            ("feeder", "VH1", int(t) + 5, "trip2", "T455", 3.01, 101.77, 248.0, 23.0, t + 22.5),
        ],
    )
    db.executemany(
        "INSERT INTO polls VALUES (?,?,?,?,?,?)",
        [("kl", t + 20.123, int(t) + 15, 1, 1, None), ("feeder", t + 22.5, None, None, 0, "HTTP 503")],
    )
    db.commit()
    db.close()


def test_export_and_load_roundtrip(tmp_path):
    make_piece(tmp_path / "piece.sqlite")
    summary = export_piece(tmp_path / "piece.sqlite", tmp_path / "outbox")
    assert summary["reports"] == 2 and summary["polls"] == 2 and summary["failed"] == 1
    files = sorted(p.name for p in (tmp_path / "outbox" / "2026-12-31").iterdir())
    assert len(files) == 2 and files[0].endswith(".polls.csv.gz") and files[1].endswith(".positions.csv.gz")

    merged = tmp_path / "merged.sqlite"
    assert load_chunks.load(tmp_path / "outbox", merged) == (2, 2)
    assert load_chunks.load(tmp_path / "outbox", merged) == (0, 0)  # loading twice adds nothing
    db = sqlite3.connect(merged)
    row = db.execute("SELECT lat, lon, bearing, speed FROM positions WHERE vehicle_id = 'BUS1'").fetchone()
    assert row == (pytest.approx(3.123457), pytest.approx(101.7), 48.0, 2.5)
    assert db.execute("SELECT ok, error FROM polls WHERE feed = 'feeder'").fetchone() == (0, "HTTP 503")


def git(*args, cwd):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def test_push_outbox_retries_after_a_rejected_push(tmp_path, monkeypatch):
    monkeypatch.setattr(scheduled_collect.time, "sleep", lambda s: None)
    remote = tmp_path / "remote.git"
    git("init", "-q", "--bare", "-b", "data", str(remote), cwd=tmp_path)
    git("config", "uploadpack.allowFilter", "true", cwd=remote)
    seed = tmp_path / "seed"
    git("init", "-q", "-b", "data", str(seed), cwd=tmp_path)
    (seed / "README.md").write_text("data\n")
    git("add", "README.md", cwd=seed)
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "start", cwd=seed)
    git("push", "-q", str(remote), "data", cwd=seed)
    # Reject the first push, as if another run had pushed at the same moment.
    hook = remote / "hooks" / "pre-receive"
    hook.write_text(f"#!/bin/sh\nif [ ! -f '{tmp_path}/rejected' ]; then touch '{tmp_path}/rejected'; exit 1; fi\n")
    hook.chmod(0o755)

    make_piece(tmp_path / "piece.sqlite")
    export_piece(tmp_path / "piece.sqlite", tmp_path / "outbox")
    url = remote.as_uri()
    assert push_outbox(url, tmp_path / "outbox", tmp_path / "clone", "Record test") == 2
    assert (tmp_path / "rejected").exists()
    assert not list((tmp_path / "outbox").rglob("*.csv.gz"))  # pushed files leave the outbox
    tree = git("ls-tree", "-r", "--name-only", "data", cwd=remote).splitlines()
    assert "README.md" in tree and sum(p.startswith("chunks/2026-12-31/") for p in tree) == 2
    # Apart from the README, the clone folder holds only the files this run added.
    checked_out = [p.relative_to(tmp_path / "clone").as_posix() for p in (tmp_path / "clone").rglob("*") if ".git" not in p.parts]
    assert set(checked_out) <= {"README.md", "chunks", "chunks/2026-12-31"} | {f"chunks/2026-12-31/{Path(p).name}" for p in tree}
