#!/usr/bin/env python3
"""
Theme Park: Cloudera AI install jobs.

The data generator runs elsewhere (Docker, behind HTTPS). This project runs the
application (dashboard, analytics API, agents). The install is:

  1. Node.js 22 via nvm in user space (no sudo on Cloudera AI)
  2. npm ci in theme-park-application/
  3. npm run build with VITE_BACKEND_URL=/ : the bundle calls its own origin,
     where the application server also proxies the generator's live paths

The AMP creates two jobs and runs them before starting the application, each
a script with no arguments (a job may run in a kernel whose argv is its own):

    cml/install_deps.py       "Install dependencies": 1-2
    cml/build_frontend.py     "Build frontend": 3
    python cml/install.py     both (cml/start_app.py runs this if they did not)

Re-run "Build frontend" after changing any VITE_* variable; those are baked
into the bundle. Everything else is entered on the application's Settings page.
"""

import argparse
import os
import subprocess
import sys
from pathlib import Path

NODE_MAJOR = "22"
NVM_VERSION = "v0.40.1"


def repo_root():
    # Cloudera AI may run task scripts in a kernel without __file__; the working
    # directory is then the project root.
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


def sh(script, cwd=None, env=None):
    """Run a bash script with nvm loaded, streaming output. Raises on failure."""
    prelude = f'export NVM_DIR="{NVM_DIR}"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"; set -euo pipefail\n'
    print(f"$ {script.strip()}", flush=True)
    subprocess.run(["bash", "-c", prelude + script], cwd=cwd, env=env or os.environ.copy(), check=True)


def install_node():
    if not (NVM_DIR / "nvm.sh").exists():
        sh(f"curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/{NVM_VERSION}/install.sh | PROFILE=/dev/null bash")
    sh(f"nvm install {NODE_MAJOR} && nvm alias default {NODE_MAJOR} && node --version && npm --version")


def npm_install():
    sh("npm ci --no-audit --no-fund", cwd=APP_DIR)


def build_frontend():
    if not (NVM_DIR / "nvm.sh").exists():
        raise SystemExit("Node.js is not installed: run the \"Install dependencies\" job first")
    if not (APP_DIR / "node_modules").exists():
        npm_install()
    env = os.environ.copy()
    env["VITE_BACKEND_URL"] = "/"
    # Leave VITE_APPLICATION_URL unset: same origin is the default.
    env.pop("VITE_APPLICATION_URL", None)
    # Vite's build is memory-hungry on small sessions.
    env.setdefault("NODE_OPTIONS", "--max-old-space-size=3072")
    sh("npm run build", cwd=APP_DIR, env=env)
    index = APP_DIR / "web" / "dist" / "index.html"
    if not index.exists():
        raise SystemExit(f"build finished but {index} is missing")
    print(f"[OK] frontend built: {index.parent}", flush=True)


def main(step="all"):
    print(f"Theme Park install ({step}): project root {ROOT}", flush=True)
    if not (APP_DIR / "package.json").exists():
        raise SystemExit(f"{APP_DIR}/package.json not found: is this the themepark-full repo?")
    if step in ("deps", "all"):
        install_node()
        npm_install()
    if step in ("frontend", "all"):
        build_frontend()


def in_kernel():
    # A job on a JupyterLab runtime runs in a Jupyter kernel: its argv is the
    # kernel's own, and any SystemExit, even exit 0, shows as an exception.
    return "ipykernel" in sys.modules or "ipykernel" in Path(sys.argv[0] if sys.argv else "").name


def run(step="all"):
    try:
        main(step)
        return
    except subprocess.CalledProcessError as e:
        message = f"command failed with exit code {e.returncode}"
    except SystemExit as e:
        if not e.code:
            return
        message = str(e.code)
    print(f"[ERROR] {message}", flush=True)
    if in_kernel():
        raise RuntimeError(message)
    sys.exit(1)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Install the dependencies and build the dashboard")
    ap.add_argument("--step", choices=["deps", "frontend", "all"], default="all")
    run(ap.parse_args([] if in_kernel() else sys.argv[1:]).step)
