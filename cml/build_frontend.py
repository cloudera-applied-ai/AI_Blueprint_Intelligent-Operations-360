#!/usr/bin/env python3
"""
Theme Park: the "Build frontend" job (the dashboard bundle in theme-park-application/web/dist).

The AMP runs it before starting the application; run it again after changing a VITE_* variable or pulling frontend changes.
The work is in cml/install.py.
"""

import sys
from pathlib import Path


def cml_dir():
    # Cloudera AI may run job scripts in a kernel without __file__; the working
    # directory is then the project root.
    f = globals().get("__file__")
    if f:
        return Path(f).resolve().parent
    for c in (Path.cwd(), Path("/home/cdsw")):
        if (c / "cml" / "install.py").exists():
            return (c / "cml").resolve()
    return Path.cwd() / "cml"


sys.path.insert(0, str(cml_dir()))

import install  # noqa: E402

install.run("frontend")
