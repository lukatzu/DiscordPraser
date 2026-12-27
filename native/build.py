"""
Build script for the optional native C telemetry accelerator.

Usage:
    python native/build.py

Automatically detects gcc, clang, or MSVC cl and compiles
native/telemetry_fast.c into native/telemetry_fast.dll (Windows),
.dylib (macOS), or .so (Linux).
"""

from __future__ import annotations

import platform
import shutil
import subprocess
import sys
from pathlib import Path

NATIVE_DIR = Path(__file__).resolve().parent
SRC = NATIVE_DIR / "telemetry_fast.c"


def target_path() -> Path:
    sys_name = platform.system().lower()
    if sys_name == "windows":
        return NATIVE_DIR / "telemetry_fast.dll"
    if sys_name == "darwin":
        return NATIVE_DIR / "telemetry_fast.dylib"
    return NATIVE_DIR / "telemetry_fast.so"


def main() -> int:
    out = target_path()
    is_win = platform.system().lower() == "windows"

    gcc = shutil.which("gcc")
    clang = shutil.which("clang")
    cc = shutil.which("cc")
    cl = shutil.which("cl")

    if is_win:
        # Also check standard MinGW / LLVM locations on Windows
        for cand in (
            r"C:\msys64\ucrt64\bin\gcc.exe",
            r"C:\msys64\mingw64\bin\gcc.exe",
            r"C:\mingw64\bin\gcc.exe",
            r"C:\Program Files\LLVM\bin\clang.exe",
        ):
            if not gcc and Path(cand).is_file():
                if cand.endswith("clang.exe"):
                    clang = clang or cand
                else:
                    gcc = cand

    cmd: list[str] | None = None
    if gcc:
        flags = ["-O3", "-shared"] + (["-static-libgcc"] if is_win else ["-fPIC"])
        cmd = [gcc, *flags, str(SRC), "-o", str(out)]
    elif clang:
        flags = ["-O3", "-shared"] + ([] if is_win else ["-fPIC"])
        cmd = [clang, *flags, str(SRC), "-o", str(out)]
    elif cc and not is_win:
        cmd = [cc, "-O3", "-shared", "-fPIC", str(SRC), "-o", str(out)]
    elif cl and is_win:
        cmd = [cl, "/O2", "/LD", str(SRC), f"/Fe:{out}"]

    if not cmd:
        print("No C compiler found (checked gcc, clang, cc, cl).")
        if is_win:
            print("To enable native C acceleration on Windows, install MinGW-w64 or LLVM, e.g.:")
            print("  winget install BrechtSanders.WinLibs.POSIX.UCRT")
            print("Then run: python native/build.py")
        return 1

    print("Compiling:", " ".join(cmd))
    proc = subprocess.run(cmd, cwd=str(NATIVE_DIR))
    if proc.returncode == 0 and out.is_file():
        print(f"Built native accelerator: {out} ({out.stat().st_size:,} bytes)")
        return 0
    return proc.returncode or 1


if __name__ == "__main__":
    raise SystemExit(main())
