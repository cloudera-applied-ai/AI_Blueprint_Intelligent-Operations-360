#!/usr/bin/env python3
"""
Theme Park: Cloudera AI application entry point.

Runs the application server (theme-park-application/server) on CDSW_APP_PORT:
the dashboard, the analytics API, the LLM features and the agent harness. The
analytics SQL goes to the generator's read-only endpoint with its ingest
token, and the generator's live paths (/api/live, /api/control, /ws) are
proxied with its app token, both added server-side. The Cloudera data
services are shown on the Settings page as mock connectors.

Nothing has to be set before it starts: the generator and its tokens and the
LLM are entered on the application's Settings page, which saves them in the
project (~/.themepark).
"""

import os
import subprocess
import sys
from pathlib import Path


def repo_root():
    f = globals().get("__file__")
    if f:
        return Path(f).resolve().parent.parent
    for c in (Path.cwd(), Path("/home/cdsw")):
        if (c / "theme-park-application" / "package.json").exists():
            return c.resolve()
    return Path.cwd()


ROOT = repo_root()
APP_DIR = ROOT / "theme-park-application"
NVM_DIR = Path.home() / ".nvm"
STATE_DIR = Path.home() / ".themepark"


def nvm_bash(script):
    return ["bash", "-c",
            f'export NVM_DIR="{NVM_DIR}"; . "$NVM_DIR/nvm.sh"; nvm use --silent default >/dev/null; {script}']


def server_env():
    env = os.environ.copy()
    get = lambda name, default="": env.get(name, default).strip()

    env.update({
        "NODE_ENV": "production",
        "HOST": "127.0.0.1",  # Cloudera AI applications must bind localhost
        "QUERY_ENGINE": "generator",
        "HARNESS_LOG_DIR": get("HARNESS_LOG_DIR", str(STATE_DIR / "harness")),
    })
    return env


def main():
    env = server_env()

    if not (NVM_DIR / "nvm.sh").exists() or not (APP_DIR / "web" / "dist" / "index.html").exists():
        print("Not installed yet: running cml/install.py first", flush=True)
        subprocess.run([sys.executable, str(ROOT / "cml" / "install.py")], cwd=ROOT, check=True)

    Path(env["HARNESS_LOG_DIR"]).mkdir(parents=True, exist_ok=True)
    print(f"Starting on 127.0.0.1:{env.get('CDSW_APP_PORT', '?')}", flush=True)
    server = subprocess.Popen(nvm_bash("exec node server/index.js"), cwd=APP_DIR, env=env)
    try:
        server.wait()
    finally:
        if server.poll() is None:
            server.terminate()
            try:
                server.wait(timeout=15)
            except subprocess.TimeoutExpired:
                server.kill()
    sys.exit(server.returncode)


if __name__ == "__main__":
    main()
