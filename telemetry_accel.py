"""
High-speed telemetry scanner for Discord Activity (NDJSON) logs.

Automatically uses the compiled native C shared library (native/telemetry_fast.dll/.so/.dylib)
via Python's built-in ctypes when available, and falls back to a fast chunked raw-byte
regex + integer-date Python scanner that avoids per-line json.loads() and datetime allocations.
"""

from __future__ import annotations

import ctypes
import json
import platform
import re
import sys
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

NATIVE_DIR = Path(__file__).resolve().parent / "native"
CHUNK_BYTES = 4 * 1024 * 1024  # 4 MB streaming chunks

_NATIVE_LIB: ctypes.CDLL | None = None
_NATIVE_CHECKED = False


def _native_lib_candidates() -> list[Path]:
    sys_name = platform.system().lower()
    if sys_name == "windows":
        fname = "telemetry_fast.dll"
    elif sys_name == "darwin":
        fname = "telemetry_fast.dylib"
    else:
        fname = "telemetry_fast.so"

    candidates: list[Path] = []
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / "native" / fname)
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).resolve().parent
        candidates.append(exe_dir / "native" / fname)
        candidates.append(exe_dir / fname)
    candidates.append(NATIVE_DIR / fname)
    return candidates


def get_native_lib() -> ctypes.CDLL | None:
    global _NATIVE_LIB, _NATIVE_CHECKED
    if _NATIVE_CHECKED:
        return _NATIVE_LIB
    _NATIVE_CHECKED = True
    lib_path = next((p for p in _native_lib_candidates() if p.is_file()), None)
    if lib_path is None:
        return None
    try:
        lib = ctypes.CDLL(str(lib_path))
        lib.telemetry_create.argtypes = [ctypes.c_int]
        lib.telemetry_create.restype = ctypes.c_void_p

        lib.telemetry_feed.argtypes = [
            ctypes.c_void_p,
            ctypes.c_char_p,
            ctypes.c_size_t,
            ctypes.c_uint64,
        ]
        lib.telemetry_feed.restype = ctypes.c_uint64

        lib.telemetry_finish_json.argtypes = [ctypes.c_void_p]
        lib.telemetry_finish_json.restype = ctypes.c_void_p

        lib.telemetry_free_str.argtypes = [ctypes.c_void_p]
        lib.telemetry_free_str.restype = None

        lib.telemetry_destroy.argtypes = [ctypes.c_void_p]
        lib.telemetry_destroy.restype = None

        _NATIVE_LIB = lib
    except Exception:
        _NATIVE_LIB = None
    return _NATIVE_LIB


def resolve_tz_offset_minutes(tz_spec: str | None) -> int:
    if not tz_spec or tz_spec.strip().lower() == "local":
        off = datetime.now().astimezone().utcoffset() or timedelta(0)
        return int(off.total_seconds() // 60)
    spec = tz_spec.strip().upper()
    if spec in ("UTC", "GMT", "Z", "UTC+0", "UTC-0", "UTC+00:00"):
        return 0
    m = re.match(r"^UTC([+-])(\d{1,2})(?::(\d{2}))?$", spec)
    if m:
        sign = 1 if m.group(1) == "+" else -1
        return sign * (int(m.group(2)) * 60 + int(m.group(3) or "0"))
    off = datetime.now().astimezone().utcoffset() or timedelta(0)
    return int(off.total_seconds() // 60)


def _iter_aligned_chunks(source: Any, relpath: str):
    """Yield raw byte chunks ending on newline boundaries."""
    with source.open_binary(relpath) as fh:
        carry = b""
        while True:
            chunk = fh.read(CHUNK_BYTES)
            if not chunk:
                if carry:
                    yield carry
                break
            data = carry + chunk
            last_nl = data.rfind(b"\n")
            if last_nl == -1:
                carry = data
                continue
            yield data[: last_nl + 1]
            carry = data[last_nl + 1 :]


def _scan_native(
    lib: ctypes.CDLL,
    source: Any,
    ordered_files: list[dict[str, Any]],
    tz_offset_min: int,
    max_lines_per_file: int,
) -> tuple[dict[str, Any], int, bool]:
    ctx = lib.telemetry_create(tz_offset_min)
    if not ctx:
        raise RuntimeError("Failed to allocate native telemetry scanner context")

    files_scanned = 0
    truncated = False
    try:
        for finfo in ordered_files:
            relpath = finfo["path"]
            if not relpath.lower().endswith((".json", ".ndjson", ".jsonl")):
                continue
            file_lines = 0
            checked_first = False
            for block in _iter_aligned_chunks(source, relpath):
                if not checked_first:
                    checked_first = True
                    stripped = block.lstrip()
                    if not stripped.startswith(b"{"):
                        break  # Not NDJSON
                if max_lines_per_file > 0:
                    remaining = max_lines_per_file - file_lines
                    if remaining <= 0:
                        truncated = True
                        break
                    fed = lib.telemetry_feed(ctx, block, len(block), remaining)
                    file_lines += int(fed)
                    if file_lines >= max_lines_per_file:
                        # Check if more non-empty content remained in this block or file
                        if block.count(b"\n") > fed:
                            truncated = True
                            break
                        # Peek next chunk on next loop iteration
                else:
                    fed = lib.telemetry_feed(ctx, block, len(block), 0)
                    file_lines += int(fed)
            if file_lines > 0:
                files_scanned += 1

        raw_ptr = lib.telemetry_finish_json(ctx)
        if not raw_ptr:
            raise RuntimeError("Native telemetry scanner returned NULL")
        try:
            raw_bytes = ctypes.string_at(raw_ptr)
            parsed = json.loads(raw_bytes.decode("utf-8", errors="replace"))
        finally:
            lib.telemetry_free_str(raw_ptr)
        return parsed, files_scanned, truncated
    finally:
        lib.telemetry_destroy(ctx)


# ---------- Fast Pure-Python Chunked bytes.find Scanner ----------

_GAME_EVENTS = {
    "launch_game",
    "game_opened",
    "running_game_changed",
    "activity_updated",
    "game_detected",
    "playing_game",
    "application_launched",
}
_GAME_NAME_FALLBACK_EVENTS = {"launch_game", "game_opened", "running_game_changed"}
_VOICE_JOIN_EVENTS = {
    "join_voice_channel",
    "join_call",
    "start_call",
    "call_started",
    "voice_connection_success",
}
_VOICE_LEAVE_EVENTS = {"leave_voice_channel", "voice_disconnect", "leave_call", "call_ended"}
_STREAM_EVENTS = {"stream_started", "video_stream_started", "go_live", "start_stream", "stream_created"}
_APP_OPEN_EVENTS = {"app_opened", "application_opened", "session_start"}
_LOGIN_EVENTS = {"login_successful", "user_login"}
_JOIN_GUILD_EVENTS = {"join_guild", "guild_joined"}
_LEAVE_GUILD_EVENTS = {"leave_guild", "guild_left"}

_B_DUR_RE = re.compile(
    rb'"(duration_ms|duration|voice_duration|call_duration|duration_sec)"\s*:\s*"?([0-9]+(?:\.[0-9]+)?)'
)


def _find_json_str(line: bytes, key: bytes) -> bytes:
    """Extract raw JSON string value bytes for key (e.g. b'"event_type":') via C bytes.find."""
    i = line.find(key)
    if i == -1:
        return b""
    j = i + len(key)
    n = len(line)
    while j < n and line[j] in (32, 9):  # ' ', '\t'
        j += 1
    if j >= n or line[j] != 34:  # '"'
        return b""
    start = j + 1
    e = line.find(b'"', start)
    while e != -1 and line[e - 1] == 92:  # escaped quote \"
        # Count consecutive backslashes to avoid false positive on \\"
        bs = 1
        k = e - 2
        while k >= start and line[k] == 92:
            bs += 1
            k -= 1
        if bs % 2 == 0:
            break
        e = line.find(b'"', e + 1)
    return line[start:e] if e != -1 else b""


def _find_json_scalar(line: bytes, key: bytes) -> bytes:
    """Extract either a JSON string or bare numeric token for timestamp fields."""
    i = line.find(key)
    if i == -1:
        return b""
    j = i + len(key)
    n = len(line)
    while j < n and line[j] in (32, 9):
        j += 1
    if j >= n:
        return b""
    ch = line[j]
    if ch == 34:  # '"'
        start = j + 1
        e = line.find(b'"', start)
        while e != -1 and line[e - 1] == 92:
            bs = 1
            k = e - 2
            while k >= start and line[k] == 92:
                bs += 1
                k -= 1
            if bs % 2 == 0:
                break
            e = line.find(b'"', e + 1)
        return line[start:e] if e != -1 else b""
    if 48 <= ch <= 57:  # '0'..'9'
        e = j + 1
        while e < n and (48 <= line[e] <= 57):
            e += 1
        return line[j:e]
    return b""


def _decode_json_bytes(raw: bytes) -> str:
    if b"\\" in raw:
        try:
            s = json.loads(b'"' + raw + b'"')
        except Exception:
            s = raw.decode("utf-8", errors="replace")
    else:
        s = raw.decode("utf-8", errors="replace")
    s = s.strip()
    while len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] == "'" and s[-1] == "'")):
        s = s[1:-1].strip()
    return s


def _norm_os_fast(s: str) -> str:
    if not s:
        return ""
    low = s.lower()
    if "win" in low:
        return "Windows"
    if "mac" in low or "darwin" in low or "os x" in low:
        return "macOS"
    if "ios" in low or "iphone" in low or "ipad" in low:
        return "iOS"
    if "android" in low:
        return "Android"
    if "linux" in low:
        return "Linux"
    return s[:30]


def _norm_client_fast(b: str, os_norm: str) -> str:
    if not b:
        return "Discord Mobile" if os_norm in ("iOS", "Android") else ""
    low = b.lower()
    if "discord ios" in low or "discord android" in low or "mobile" in low:
        return "Discord Mobile"
    if "discord client" in low or low == "discord":
        return "Discord Desktop"
    if any(x in low for x in ("chrome", "firefox", "safari", "edge", "opera", "brave")):
        return f"Web ({b[:24]})"
    return b[:30]


def _scan_fast_python(
    source: Any,
    ordered_files: list[dict[str, Any]],
    tz_offset_min: int,
    max_lines_per_file: int,
) -> tuple[dict[str, Any], int, bool]:
    event_types: Counter[str] = Counter()
    by_month: Counter[str] = Counter()
    by_hour = [0] * 24
    by_weekday = [0] * 7
    os_counts: Counter[str] = Counter()
    client_counts: Counter[str] = Counter()
    game_counts: Counter[str] = Counter()
    reacted_emojis: Counter[str] = Counter()
    country_counts: Counter[str] = Counter()

    voice_joins = 0
    voice_leaves = 0
    total_voice_sec = 0.0
    timed_voice_sessions = 0
    longest_voice_sec = 0.0
    streams_started = 0
    reactions_added = 0
    servers_joined = 0
    servers_left = 0
    app_opens = 0
    logins = 0
    total_events = 0
    files_scanned = 0
    truncated = False

    # Caches to eliminate repeated date/string work across millions of events
    date_ord_cache: dict[bytes, int] = {}
    ord_info_cache: dict[int, tuple[str, int]] = {}  # ordinal -> ("YYYY-MM", weekday)
    os_cache: dict[bytes, str] = {}
    client_cache: dict[tuple[bytes, str], str] = {}
    etype_cache: dict[bytes, tuple[str, str]] = {}
    open_voice_joins: dict[str, int] = {}

    epoch_ord_1970 = date(1970, 1, 1).toordinal()

    def _ord_info(ord_val: int) -> tuple[str, int]:
        info = ord_info_cache.get(ord_val)
        if info is None:
            dt_d = date.fromordinal(ord_val)
            info = (f"{dt_d.year:04d}-{dt_d.month:02d}", dt_d.weekday())
            ord_info_cache[ord_val] = info
        return info

    def _parse_ts_fast(line: bytes) -> tuple[int | None, int | None, int | None]:
        """Return (utc_epoch_sec, local_ord, local_hour) using C bytes.find + cached integer math."""
        raw = _find_json_scalar(line, b'"timestamp":')
        if not raw:
            raw = (
                _find_json_scalar(line, b'"client_track_timestamp":')
                or _find_json_scalar(line, b'"client_send_timestamp":')
                or _find_json_scalar(line, b'"event_timestamp":')
                or _find_json_scalar(line, b'"created_at":')
                or _find_json_scalar(line, b'"event_time":')
            )
        if raw:
            # Strip escaped literal quotes like \"2025-05-01T14:22:10Z\"
            if raw[0] == 92 and len(raw) > 2 and raw[1] == 34:
                raw = raw[2:]
            elif raw[0] == 34:
                raw = raw[1:]
            if len(raw) >= 19 and raw[4] == 45 and raw[7] == 45 and raw[13] == 58 and raw[16] == 58:
                dbytes = raw[:10]
                ord_val = date_ord_cache.get(dbytes)
                if ord_val is None:
                    try:
                        ord_val = date(int(dbytes[0:4]), int(dbytes[5:7]), int(dbytes[8:10])).toordinal()
                    except ValueError:
                        return (None, None, None)
                    date_ord_cache[dbytes] = ord_val
                try:
                    hr = int(raw[11:13])
                    mi = int(raw[14:16])
                    se = int(raw[17:19])
                except ValueError:
                    return (None, None, None)
                utc_sec = (ord_val - epoch_ord_1970) * 86400 + hr * 3600 + mi * 60 + se
                day_shift, local_mins = divmod(hr * 60 + mi + tz_offset_min, 1440)
                return (utc_sec, ord_val + day_shift, local_mins // 60)
            # Numeric epoch seconds or milliseconds
            stripped = raw.rstrip(b'\\"')
            if stripped.isdigit() and len(stripped) >= 9:
                num = int(stripped)
                utc_sec = num // 1000 if num > 100_000_000_000 else num
                local_sec = utc_sec + tz_offset_min * 60
                days, rem = divmod(local_sec, 86400)
                return (utc_sec, epoch_ord_1970 + days, rem // 3600)

        draw = _find_json_str(line, b'"day_pt":')
        if draw:
            if draw[0] == 92 and len(draw) > 2 and draw[1] == 34:
                draw = draw[2:]
            if len(draw) >= 10 and draw[4] == 45 and draw[7] == 45:
                dbytes = draw[:10]
                ord_val = date_ord_cache.get(dbytes)
                if ord_val is None:
                    try:
                        ord_val = date(int(dbytes[0:4]), int(dbytes[5:7]), int(dbytes[8:10])).toordinal()
                    except ValueError:
                        return (None, None, None)
                    date_ord_cache[dbytes] = ord_val
                utc_sec = (ord_val - epoch_ord_1970) * 86400 + 43200
                day_shift, local_mins = divmod(720 + tz_offset_min, 1440)
                return (utc_sec, ord_val + day_shift, local_mins // 60)
        return (None, None, None)

    for finfo in ordered_files:
        relpath = finfo["path"]
        if not relpath.lower().endswith((".json", ".ndjson", ".jsonl")):
            continue
        file_lines = 0
        file_events = 0
        checked_first = False
        hit_cap = False

        for block in _iter_aligned_chunks(source, relpath):
            if not checked_first:
                checked_first = True
                if not block.lstrip().startswith(b"{"):
                    break  # Not NDJSON

            for line in block.splitlines():
                if not line or line[0] != 123:  # '{'
                    line = line.lstrip()
                    if not line or line[0] != 123:
                        continue
                file_lines += 1
                if max_lines_per_file > 0 and file_lines > max_lines_per_file:
                    truncated = True
                    hit_cap = True
                    break

                file_events += 1
                total_events += 1

                # 1. event_type
                eb = _find_json_str(line, b'"event_type":') or _find_json_str(line, b'"type":')
                if eb:
                    cached_et = etype_cache.get(eb)
                    if cached_et is None:
                        et_s = _decode_json_bytes(eb) or "unknown"
                        cached_et = (et_s, et_s.lower())
                        etype_cache[eb] = cached_et
                    etype, et_low = cached_et
                else:
                    etype, et_low = "unknown", "unknown"
                event_types[etype] += 1

                # 2. timestamp
                utc_sec, local_ord, local_hr = _parse_ts_fast(line)
                if local_ord is not None and local_hr is not None:
                    ym, wd = _ord_info(local_ord)
                    by_month[ym] += 1
                    by_hour[local_hr] += 1
                    by_weekday[wd] += 1

                # 3. OS & Client
                ob = _find_json_str(line, b'"os":')
                if not ob and b'_os":' in line:
                    ob = _find_json_str(line, b'"client_os":') or _find_json_str(line, b'"device_os":')
                if ob:
                    os_n = os_cache.get(ob)
                    if os_n is None:
                        os_n = _norm_os_fast(_decode_json_bytes(ob))
                        os_cache[ob] = os_n
                    if os_n:
                        os_counts[os_n] += 1
                else:
                    os_n = ""

                bb = _find_json_str(line, b'"browser":')
                if not bb:
                    if b'"client_type":' in line:
                        bb = _find_json_str(line, b'"client_type":')
                    elif b'"platform":' in line:
                        bb = _find_json_str(line, b'"platform":')
                ckey = (bb, os_n)
                cli_n = client_cache.get(ckey)
                if cli_n is None:
                    cli_n = _norm_client_fast(_decode_json_bytes(bb) if bb else "", os_n)
                    client_cache[ckey] = cli_n
                if cli_n:
                    client_counts[cli_n] += 1

                # 4. Country (fast guard: only parse if key substring exists)
                if b'"country' in line:
                    cb = _find_json_str(line, b'"country_code":') or _find_json_str(line, b'"country":')
                    if cb:
                        cc = _decode_json_bytes(cb).upper()
                        if 2 <= len(cc) <= 30:
                            country_counts[cc] += 1

                # 5. Rare event-specific extractions
                if et_low in _GAME_EVENTS or "game" in et_low:
                    gb = (
                        _find_json_str(line, b'"game":')
                        or _find_json_str(line, b'"game_name":')
                        or _find_json_str(line, b'"application_name":')
                        or _find_json_str(line, b'"activity_name":')
                    )
                    if not gb and et_low in _GAME_NAME_FALLBACK_EVENTS:
                        gb = _find_json_str(line, b'"name":')
                    if gb:
                        gclean = _decode_json_bytes(gb)
                        if gclean and gclean.lower() not in ("discord", "unknown", "none", "null"):
                            game_counts[gclean] += 1
                elif et_low in _VOICE_JOIN_EVENTS:
                    voice_joins += 1
                    if utc_sec is not None:
                        cb = _find_json_str(line, b'"channel_id":') or _find_json_str(line, b'"rtc_connection_id":')
                        vkey = _decode_json_bytes(cb) if cb else "_default"
                        open_voice_joins[vkey] = utc_sec
                elif et_low in _VOICE_LEAVE_EVENTS:
                    voice_leaves += 1
                    dur_sec: float | None = None
                    dm = _B_DUR_RE.search(line)
                    if dm:
                        dkey = dm.group(1)
                        dv = float(dm.group(2))
                        if dv > 0:
                            dur_sec = dv / 1000.0 if (b"ms" in dkey or dv > 86400) else dv
                    if dur_sec is None and utc_sec is not None:
                        cb = _find_json_str(line, b'"channel_id":') or _find_json_str(line, b'"rtc_connection_id":')
                        vkey = _decode_json_bytes(cb) if cb else "_default"
                        start_sec = open_voice_joins.pop(vkey, None)
                        if start_sec is not None:
                            delta = utc_sec - start_sec
                            if 5 <= delta <= 64800:
                                dur_sec = float(delta)
                    if dur_sec is not None and 0 < dur_sec <= 86400:
                        total_voice_sec += dur_sec
                        timed_voice_sessions += 1
                        if dur_sec > longest_voice_sec:
                            longest_voice_sec = dur_sec
                elif et_low in _STREAM_EVENTS:
                    streams_started += 1
                elif et_low == "add_reaction":
                    reactions_added += 1
                    rb = _find_json_str(line, b'"emoji_name":') or _find_json_str(line, b'"emoji":')
                    if rb:
                        em = _decode_json_bytes(rb)
                        if em:
                            reacted_emojis[em] += 1
                elif et_low in _JOIN_GUILD_EVENTS:
                    servers_joined += 1
                elif et_low in _LEAVE_GUILD_EVENTS:
                    servers_left += 1
                elif et_low in _APP_OPEN_EVENTS:
                    app_opens += 1
                elif et_low in _LOGIN_EVENTS:
                    logins += 1

            if hit_cap:
                break

        if file_events > 0:
            files_scanned += 1

    result = {
        "total_events_scanned": total_events,
        "summary": {
            "app_opens": app_opens,
            "logins": logins,
            "voice_joins": voice_joins,
            "voice_leaves": voice_leaves,
            "total_voice_seconds": round(total_voice_sec),
            "timed_voice_sessions": timed_voice_sessions,
            "longest_voice_seconds": round(longest_voice_sec),
            "streams_started": streams_started,
            "reactions_added": reactions_added,
            "servers_joined": servers_joined,
            "servers_left": servers_left,
        },
        "top_games": game_counts.most_common(25),
        "os_breakdown": os_counts.most_common(12),
        "client_breakdown": client_counts.most_common(12),
        "top_reacted_emojis": reacted_emojis.most_common(20),
        "countries": country_counts.most_common(10),
        "top_event_types": event_types.most_common(25),
        "by_month": sorted(by_month.items()),
        "by_hour": by_hour,
        "by_weekday": by_weekday,
    }
    return result, files_scanned, truncated


def compute_activity_insights_fast(
    source: Any,
    activity_files: list[dict[str, Any]],
    tz_spec: str = "local",
    max_lines_per_file: int = 0,
    force_python: bool = False,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    ordered_files = sorted(
        activity_files,
        key=lambda f: (0 if f["category"] == "analytics" else 1, -f["size"]),
    )
    tz_offset_min = resolve_tz_offset_minutes(tz_spec)

    lib = None if force_python else get_native_lib()
    if lib is not None:
        core, files_scanned, truncated = _scan_native(
            lib, source, ordered_files, tz_offset_min, max_lines_per_file
        )
        engine = "native_c"
    else:
        core, files_scanned, truncated = _scan_fast_python(
            source, ordered_files, tz_offset_min, max_lines_per_file
        )
        engine = "fast_python"

    elapsed_ms = round((time.perf_counter() - t0) * 1000)
    return {
        "has_activity_files": len(activity_files) > 0,
        "files_total": len(activity_files),
        "files_scanned": files_scanned,
        "truncated": truncated,
        "max_lines_per_file": max_lines_per_file,
        "tz_spec": tz_spec,
        "engine": engine,
        "cached": False,
        "elapsed_ms": elapsed_ms,
        **core,
    }
