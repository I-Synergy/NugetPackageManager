#!/usr/bin/env python3
"""Stop hook: build the solution when source changed since the last successful build.

Claude-only: exits 0 immediately unless CLAUDE_PROJECT_DIR is set.

Rules:
  - no *.sln / *.slnx at the repo root -> nothing to build
  - build when the marker .ai/tmp/lastbuild-success is missing, or any file under
    src/ or tests/ is newer than the marker
  - on success, touch the marker
  - on failure, write the build output to stderr and exit 2. Claude Code treats
    exit 2 as a blocking error: the stop is refused and the errors reach the model
  - a payload with "stop_hook_active": true exits 0 at once, so a failing build
    cannot trap the session in a stop loop

Opt-out for untrusted checkouts: building runs the repository's own code (MSBuild
targets, analyzers, source generators). Set AI_SKIP_STOP_BUILD=1 in the environment
that starts Claude Code to skip the build entirely. Leave it unset for checkouts you
trust. The hook then exits 0 without building and says so on stderr.
"""

import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common  # noqa: E402

ROOT = _common.ROOT
MARKER = ROOT / ".ai" / "tmp" / "lastbuild-success"
WATCHED_DIRS = ("src", "tests")
OPT_OUT_ENV = "AI_SKIP_STOP_BUILD"
OPT_OUT_VALUES = ("1", "true", "yes", "on")
EXIT_BLOCK = 2  # Claude Code: exit 2 on a Stop hook blocks the stop and shows stderr


def opted_out() -> bool:
    return os.environ.get(OPT_OUT_ENV, "").strip().lower() in OPT_OUT_VALUES


def has_solution() -> bool:
    return any(ROOT.glob("*.sln")) or any(ROOT.glob("*.slnx"))


def needs_build() -> bool:
    if not MARKER.is_file():
        return True
    marker_time = MARKER.stat().st_mtime
    for name in WATCHED_DIRS:
        base = ROOT / name
        if not base.is_dir():
            continue
        for dirpath, _dirnames, filenames in os.walk(base):
            for filename in filenames:
                if os.stat(os.path.join(dirpath, filename)).st_mtime > marker_time:
                    return True
    return False


def stop_hook_active() -> bool:
    """True when Claude Code re-entered the Stop hook after a previous block."""
    payload = _common.read_payload()
    return payload.get("stop_hook_active") is True


def _fail(lines: list[str]) -> int:
    for line in lines:
        print(line, file=sys.stderr)
    return EXIT_BLOCK


def main() -> int:
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    if not os.environ.get("CLAUDE_PROJECT_DIR"):
        return 0
    if opted_out():
        print(f"stop_build.py: build skipped ({OPT_OUT_ENV} is set)", file=sys.stderr)
        return 0
    if not has_solution() or not needs_build():
        return 0
    if stop_hook_active():
        return 0

    env = dict(os.environ, MSBUILDDISABLENODEREUSE="1")
    MARKER.parent.mkdir(parents=True, exist_ok=True)
    command = ["dotnet", "build", "--nologo", "--verbosity", "minimal", "-nodeReuse:false"]
    try:
        result = subprocess.run(
            command, cwd=str(ROOT), env=env, capture_output=True, text=True, errors="replace"
        )
    except OSError as exc:
        return _fail([f"stop_build.py: could not run dotnet build: {exc}"])

    if result.returncode != 0:
        output = (result.stdout or "") + (result.stderr or "")
        return _fail(
            ["stop_build.py: dotnet build failed; fix these errors before stopping:", output.rstrip()]
        )
    MARKER.touch()
    return 0


if __name__ == "__main__":
    sys.exit(main())
