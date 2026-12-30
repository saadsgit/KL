"""Record live bus positions in pieces and save each piece to the repository's `data` branch.

Made for schedulers that can start a job at most once an hour, such as a Kiro Web scheduled
task. Each run calls this script repeatedly until its last line of output is DONE:

    python3 pipeline/scheduled_collect.py

The first call of a run sets the end time to 6 minutes past the next hour, so consecutive hourly
runs overlap and nothing is missed while the next run starts up. Each call polls both feeds every
30 s (like collector.py) for up to 25 minutes, then commits two gzipped CSV files:

    chunks/<KL date>/<UTC start>-<UTC end>-<id>.positions.csv.gz   one row per bus report
    chunks/<KL date>/<UTC start>-<UTC end>-<id>.polls.csv.gz       one row per download attempt

load_chunks.py combines them into one SQLite database for reliability.py.

On first use the script installs its two dependencies (requests, gtfs-realtime-bindings) into
pipeline/.venv, so a fresh machine only needs Python 3.10+ and git with push access.
"""

from __future__ import annotations

import argparse
import collections
import csv
import datetime as dt
import gzip
import json
import logging
import os
import random
import secrets
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

from feeds import DATA_DIR, KL_TZ  # standard library only; collector (requests, protobuf) loads later

HERE = Path(__file__).resolve().parent
VENV = HERE / ".venv"
REQUIREMENTS = HERE / "requirements-collector.txt"
PIECE_S = 25 * 60
OVERLAP_S = 6 * 60
BRANCH = "data"
STATE_FILE = DATA_DIR / "scheduled_run.json"
WORK_DIR = DATA_DIR / "pieces"  # raw SQLite pieces while recording
STAGING_DIR = DATA_DIR / "outbox"  # exported files waiting to be pushed
CLONE_DIR = DATA_DIR / "data-branch"

POSITION_COLUMNS = ["feed", "vehicle_id", "ts", "trip_id", "route_id", "lat", "lon", "bearing", "speed", "fetched_at"]
POLL_COLUMNS = ["feed", "fetched_at", "header_ts", "vehicles", "ok", "error"]


def ensure_dependencies() -> None:
    """Re-run this script inside pipeline/.venv, installing its dependencies the first time."""
    try:
        import google.transit.gtfs_realtime_pb2  # noqa: F401
        import requests  # noqa: F401

        return
    except ImportError:
        if os.environ.get("KL_COLLECT_BOOTSTRAPPED"):
            raise
    python = VENV / "bin" / "python"
    uv = shutil.which("uv")
    if not python.exists():
        subprocess.run([uv, "venv", "-q", str(VENV)] if uv else [sys.executable, "-m", "venv", str(VENV)], check=True)
    if uv:
        subprocess.run([uv, "pip", "install", "-q", "--python", str(python), "-r", str(REQUIREMENTS)], check=True)
    else:
        subprocess.run([str(python), "-m", "pip", "install", "-q", "-r", str(REQUIREMENTS)], check=True)
    os.environ["KL_COLLECT_BOOTSTRAPPED"] = "1"
    os.execv(str(python), [str(python), str(Path(__file__).resolve()), *sys.argv[1:]])


# --------------------------------------------------------------------------------------------
# Run planning
# --------------------------------------------------------------------------------------------


def plan(now: float, state: dict | None) -> dict:
    """State for a call at `now`: the run in progress, or a new run ending 6 min past the next hour."""
    if state and now < state["deadline"] + 300:
        return state
    top_of_hour = now - now % 3600  # KL is UTC+8, so UTC and KL hours start together
    return {"started": now, "deadline": top_of_hour + 3600 + OVERLAP_S, "pieces": 0, "reports": 0}


def load_state() -> dict | None:
    try:
        return json.loads(STATE_FILE.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def save_state(state: dict) -> None:
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state))


def kl_time(ts: float) -> str:
    return dt.datetime.fromtimestamp(ts, KL_TZ).strftime("%H:%M")


def utc_stamp(ts: float) -> str:
    return dt.datetime.fromtimestamp(ts, dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")


# --------------------------------------------------------------------------------------------
# Recording and exporting
# --------------------------------------------------------------------------------------------


def record_piece(db_path: Path, until: float) -> None:
    import collector  # needs requests and protobuf

    stopping = False

    def stop(*_):
        nonlocal stopping
        stopping = True

    for name in ("SIGINT", "SIGTERM", "SIGHUP"):  # stop early but still save what was recorded
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), stop)
    db = collector.open_db(db_path)
    try:
        collector.collect(db, until, lambda: not stopping)
    finally:
        db.close()


def _write_csv_gz(path: Path, header: list[str], rows) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    with gzip.open(tmp, "wt", newline="", compresslevel=9) as fh:
        writer = csv.writer(fh)
        writer.writerow(header)
        writer.writerows(rows)
    tmp.replace(path)


def export_piece(db_path: Path, staging_dir: Path) -> dict | None:
    """Write a recorded piece as gzipped CSVs under staging_dir/<KL date>/. Returns a summary."""
    db = sqlite3.connect(db_path)
    try:
        polls = db.execute("SELECT feed, fetched_at, header_ts, vehicles, ok, error FROM polls ORDER BY fetched_at").fetchall()
        if not polls:
            return None
        positions = db.execute(
            "SELECT feed, vehicle_id, ts, trip_id, route_id, round(lat, 6), round(lon, 6), round(bearing, 1),"
            " round(speed, 2), round(fetched_at, 1) FROM positions ORDER BY feed, vehicle_id, ts"
        ).fetchall()
    finally:
        db.close()
    start, end = polls[0][1], polls[-1][1]
    day = dt.datetime.fromtimestamp(start, KL_TZ).date().isoformat()
    stem = f"{utc_stamp(start)}-{utc_stamp(end)}-{secrets.token_hex(2)}"
    folder = staging_dir / day
    _write_csv_gz(folder / f"{stem}.positions.csv.gz", POSITION_COLUMNS, positions)
    _write_csv_gz(folder / f"{stem}.polls.csv.gz", POLL_COLUMNS, [(f, round(t, 1), h, v, ok, e) for f, t, h, v, ok, e in polls])
    failed = [p for p in polls if not p[4]]
    return {
        "start": start,
        "end": end,
        "reports": len(positions),
        "polls": len(polls),
        "failed": len(failed),
        "errors": collections.Counter(p[5] for p in failed).most_common(2),
    }


# --------------------------------------------------------------------------------------------
# Saving to the data branch
# --------------------------------------------------------------------------------------------


def git(*args: str, cwd: Path, check: bool = True, env: dict | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=cwd, check=check, capture_output=True, text=True, env=env)


def commit_env(cwd: Path) -> dict | None:
    """Use the machine's git identity; fall back to a collector identity without touching git config."""
    if git("config", "user.email", cwd=cwd, check=False).stdout.strip():
        return None
    name, email = "KL Transit 3D collector", "collector@users.noreply.github.com"
    return {
        **os.environ,
        "GIT_AUTHOR_NAME": name,
        "GIT_AUTHOR_EMAIL": email,
        "GIT_COMMITTER_NAME": name,
        "GIT_COMMITTER_EMAIL": email,
    }


def ensure_clone(remote: str, clone_dir: Path) -> None:
    """A partial, sparse clone of the data branch: it downloads no old data, only what it adds."""
    if (clone_dir / ".git").exists():
        return
    clone_dir.parent.mkdir(parents=True, exist_ok=True)
    result = subprocess.run(
        [
            "git",
            "clone",
            "-q",
            "--depth",
            "1",
            "--filter=blob:none",
            "--no-checkout",
            "--branch",
            BRANCH,
            "--single-branch",
            remote,
            str(clone_dir),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode:
        shutil.rmtree(clone_dir, ignore_errors=True)
        raise RuntimeError(f"could not clone the {BRANCH} branch: {result.stderr.strip()[-300:]}")
    git("sparse-checkout", "set", "--no-cone", "/README.md", cwd=clone_dir)


def push_outbox(remote: str, staging_dir: Path, clone_dir: Path, message: str, attempts: int = 6) -> int:
    """Commit every file waiting in staging_dir to the data branch. Returns how many were pushed."""
    files = sorted(p for p in staging_dir.rglob("*.csv.gz"))
    if not files:
        return 0
    ensure_clone(remote, clone_dir)
    env = commit_env(clone_dir)
    last_error = ""
    for attempt in range(attempts):
        try:
            # Start from the current tip every time, so a run that pushed first never blocks us.
            git("fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", BRANCH, cwd=clone_dir)
            git("checkout", "-q", "--force", "-B", BRANCH, "FETCH_HEAD", cwd=clone_dir)
            paths = []
            for f in files:
                rel = Path("chunks") / f.relative_to(staging_dir)
                (clone_dir / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(f, clone_dir / rel)
                paths.append(str(rel))
            git("add", "--sparse", "--", *paths, cwd=clone_dir)
            # Nothing new means an earlier push went through even though it reported an error.
            if git("diff", "--cached", "--quiet", cwd=clone_dir, check=False).returncode == 0:
                break
            git("commit", "-q", "-m", message, cwd=clone_dir, env=env)
            pushed = git("push", "-q", "origin", f"HEAD:{BRANCH}", cwd=clone_dir, check=False)
            if pushed.returncode == 0:
                break
            last_error = pushed.stderr.strip()[-300:]
        except subprocess.CalledProcessError as err:
            last_error = (err.stderr or str(err)).strip()[-300:]
        time.sleep(min(60, 2**attempt) + random.random() * 3)
    else:
        raise RuntimeError(f"could not push to the {BRANCH} branch: {last_error}")
    for f in files:
        f.unlink()
    return len(files)


def origin_url() -> str:
    top = git("rev-parse", "--show-toplevel", cwd=HERE).stdout.strip()
    return git("remote", "get-url", "origin", cwd=Path(top)).stdout.strip()


# --------------------------------------------------------------------------------------------


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--max-minutes", type=float, default=PIECE_S / 60, help="longest piece to record in this call")
    ap.add_argument("--remote", help="git remote to push to (default: this repository's origin)")
    args = ap.parse_args()
    logging.basicConfig(level=logging.WARNING, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")

    now = time.time()
    state = plan(now, load_state())
    save_state(state)
    remote = args.remote or origin_url()
    code = 0

    if now < state["deadline"] - 30:
        until = min(now + args.max_minutes * 60, state["deadline"])
        WORK_DIR.mkdir(parents=True, exist_ok=True)
        db_path = WORK_DIR / f"piece-{int(now)}.sqlite"
        print(f"Recording from {kl_time(now)} to {kl_time(until)} KL time...", flush=True)
        record_piece(db_path, until)
        summary = export_piece(db_path, STAGING_DIR)
        db_path.unlink(missing_ok=True)
        Path(f"{db_path}-wal").unlink(missing_ok=True)
        Path(f"{db_path}-shm").unlink(missing_ok=True)
        if summary:
            state["pieces"] += 1
            state["reports"] += summary["reports"]
            save_state(state)
            ok = summary["polls"] - summary["failed"]
            print(
                f"Recorded {summary['reports']:,} bus reports, {kl_time(summary['start'])}-{kl_time(summary['end'])} KL ({ok} of {summary['polls']} downloads OK)."
            )
            if summary["failed"]:
                print("WARNING: failed downloads: " + "; ".join(f"{n}x {e}" for e, n in summary["errors"]))
            if ok == 0:
                print("ERROR: could not reach api.data.gov.my. Check that this task's internet access allows it.")
                code = 2
        message = f"Record buses {dt.datetime.fromtimestamp(now, KL_TZ):%Y-%m-%d %H:%M} KL"
    else:
        message = f"Record buses, retry {dt.datetime.fromtimestamp(now, KL_TZ):%Y-%m-%d %H:%M} KL"

    try:
        pushed = push_outbox(remote, STAGING_DIR, CLONE_DIR, message)
        if pushed:
            print(f"Saved {pushed} files to the {BRANCH} branch.")
    except (RuntimeError, subprocess.CalledProcessError) as err:
        detail = err.stderr.strip()[-300:] if isinstance(err, subprocess.CalledProcessError) and err.stderr else str(err)
        print(f"ERROR: {detail}. The files are kept in {STAGING_DIR} and the next call tries again.")
        code = code or 3

    done = time.time() >= state["deadline"] - 30
    if done:
        print(f"This run recorded {state['reports']:,} bus reports in {state['pieces']} pieces.")
    print("DONE" if done else "MORE")
    return code


if __name__ == "__main__":
    ensure_dependencies()
    sys.exit(main())
