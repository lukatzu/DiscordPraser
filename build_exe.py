"""
Build a standalone Windows/macOS/Linux executable using PyInstaller.

Usage:
    pip install pyinstaller
    python build_exe.py

Outputs:
    dist/DiscordPraser.exe   (Windows)
    dist/DiscordPraser       (macOS / Linux)
"""

from __future__ import annotations

import os
import platform
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
NATIVE_BUILD = ROOT / "native" / "build.py"


def _native_lib_path() -> Path:
    sys_name = platform.system().lower()
    if sys_name == "windows":
        return ROOT / "native" / "telemetry_fast.dll"
    if sys_name == "darwin":
        return ROOT / "native" / "telemetry_fast.dylib"
    return ROOT / "native" / "telemetry_fast.so"


def main() -> int:
    # 1. Try to compile the optional native C telemetry accelerator first
    if NATIVE_BUILD.is_file():
        print("Attempting to build native C telemetry accelerator...")
        res = subprocess.run([sys.executable, str(NATIVE_BUILD)], cwd=str(ROOT))
        if res.returncode != 0:
            print("Continuing without native C accelerator (fast Python fallback will be used).")

    sep = ";" if os.name == "nt" else ":"
    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onefile",
        "--name",
        "DiscordPraser",
        "--add-data",
        f"{ROOT / 'static'}{sep}static",
        "--hidden-import",
        "telemetry_accel",
        "--hidden-import",
        "tkinter",
        "--hidden-import",
        "tkinter.filedialog",
    ]

    native_lib = _native_lib_path()
    if native_lib.is_file():
        print(f"Bundling native C accelerator: {native_lib.name}")
        cmd.extend(["--add-data", f"{native_lib}{sep}native"])

    cmd.append(str(ROOT / "server.py"))

    print("Running:", " ".join(cmd))
    proc = subprocess.run(cmd, cwd=str(ROOT))
    if proc.returncode != 0:
        print("\nPyInstaller build failed. Make sure PyInstaller is installed:")
        print("  pip install pyinstaller")
        return proc.returncode

    exe_name = "DiscordPraser.exe" if os.name == "nt" else "DiscordPraser"
    out_path = ROOT / "dist" / exe_name
    if out_path.is_file():
        size_mb = out_path.stat().st_size / (1024 * 1024)
        print(f"\nBuilt successfully: {out_path} ({size_mb:.1f} MB)")
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
