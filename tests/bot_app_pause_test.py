"""Exercise the maintenance helper against disposable subprocesses only."""
import json
from pathlib import Path
import signal
import subprocess
import sys
import tempfile


def stopped(pid: int) -> bool:
    return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] == "T"


def main() -> None:
    """Check successful and partial maintenance transactions."""
    tool = Path(__file__).resolve().parents[1] / "scripts/bot-app-pause.py"
    with tempfile.TemporaryDirectory() as work, subprocess.Popen(["sleep", "120"]) as first, subprocess.Popen(["sleep", "121"]) as second:
        def run(action: str, plan: str, *args: str, ok: bool = True) -> None:
            result = subprocess.run([sys.executable, tool, action, plan, *args], cwd=work,
                                    capture_output=True, timeout=8)
            assert result.returncode == (0 if ok else 1), result.stderr

        targets = ["--target", str(first.pid), "120", "--target", str(second.pid), "121"]
        try:
            run("prepare", "bad", "--target", str(first.pid), "12", ok=False)
            run("prepare", "early", *targets)
            run("resume", "early")
            run("pause", "early", ok=False)
            run("prepare", "rollback", *targets)
            path = Path(work, "rollback", "targets")
            rows = json.loads(path.read_text())
            rows[1]["start"] = "0"
            path.write_text(json.dumps(rows))
            run("pause", "rollback", ok=False)
            assert not stopped(first.pid) and not stopped(second.pid)
            run("prepare", "ok", *targets)
            run("pause", "ok")
            assert stopped(first.pid) and stopped(second.pid)
            run("prepare", "already", *targets, ok=False)
            run("pause", "ok", ok=False)
            run("resume", "ok")
            run("resume", "ok")
            assert not stopped(first.pid) and not stopped(second.pid)
        finally:
            for child in (first, second):
                child.send_signal(signal.SIGCONT)
                child.terminate()


if __name__ == "__main__":
    main()
