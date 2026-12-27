"""
Local Web Server for Discord Data Package Explorer.
Zero external dependencies (Python standard library only).

Usage:
    python server.py
    python server.py "C:/Users/Luka/Downloads/package.zip"
    python server.py --port 8765 --no-browser
"""

from __future__ import annotations

import argparse
import gzip
import html
import json
import mimetypes
import re
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from parser import (
    DiscordPackage,
    find_default_packages,
    format_timestamp_tz,
    get_local_tz_label,
)
from storage import LocalStore

IS_FROZEN = bool(getattr(sys, "frozen", False))
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
BASE_DIR = Path(sys.executable).resolve().parent if IS_FROZEN else Path(__file__).resolve().parent
STATIC_DIR = BUNDLE_DIR / "static"


class AppState:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.store = LocalStore(BASE_DIR)
        self.settings: dict[str, Any] = self.store.load_settings()
        self.package: DiscordPackage | None = None

    def load(self, path: str) -> dict[str, Any]:
        with self.lock:
            tz = self.settings.get("timezone", "local")
            ignored = self.settings.get("ignored_words", [])
            new_pkg = DiscordPackage(path, tz_spec=tz, ignored_words=ignored)
            merges = self.store.load_all_merges(new_pkg.get_package_key())
            if merges:
                new_pkg.apply_persisted_merges(merges)
            if self.package is not None:
                self.package.close()
            self.package = new_pkg
            self.settings = self.store.add_recent_package(new_pkg.source_path)
            return self.package.get_summary()

    def update_settings(
        self,
        timezone: str | None = None,
        ignored_words: list[str] | None = None,
        add_ignored: str | None = None,
        remove_ignored: str | None = None,
        remove_recent: str | None = None,
    ) -> dict[str, Any]:
        with self.lock:
            if remove_recent is not None:
                self.settings = self.store.remove_recent_package(remove_recent)
            if any(x is not None for x in (timezone, ignored_words, add_ignored, remove_ignored)):
                self.settings = self.store.update_settings(
                    timezone=timezone,
                    ignored_words=ignored_words,
                    add_ignored=add_ignored,
                    remove_ignored=remove_ignored,
                )
                if self.package is not None:
                    self.package.refresh_stats(
                        tz_spec=self.settings.get("timezone", "local"),
                        ignored_words=self.settings.get("ignored_words", []),
                    )
            return dict(self.settings)


STATE = AppState()


def _render_wrapped_html(pkg: DiscordPackage, stats: dict[str, Any], tz_label: str) -> str:
    """Build a standalone dark-themed HTML Overview / Discord Wrapped report."""
    user = pkg.account or {}
    uname = user.get("global_name") or user.get("username") or "Discord User"
    year = stats.get("year")
    title = f"Discord Wrapped {year} — {uname}" if year else f"Discord Overview — {uname}"
    subtitle = (
        f"Year {year}"
        if year
        else (
            f"{(stats.get('earliest_message') or '')[:10]} to {(stats.get('latest_message') or '')[:10]}"
            if stats.get("earliest_message")
            else "All Time"
        )
    )

    busiest = stats.get("busiest_day")
    streak = stats.get("longest_streak")
    cards = [
        ("Total Messages", f"{stats['total_messages']:,}", f"{stats['dm_messages']:,} DMs · {stats['server_messages']:,} Servers"),
        ("Words Written", f"{stats['total_words']:,}", f"{stats['total_channels']:,} channels · {stats['total_servers']:,} servers"),
        ("Attachments & Links", f"{stats['total_attachments']:,}", f"{stats.get('total_links', 0):,} shared links"),
        (
            "Busiest Day",
            busiest["date"] if busiest else "—",
            f"{busiest['count']:,} messages" if busiest else "No dated messages",
        ),
        (
            "Longest Streak",
            f"{streak['days']} days" if streak else "—",
            f"{streak['start']} → {streak['end']}" if streak else "—",
        ),
    ]
    cards_html = "".join(
        f"<div class='card stat'><div class='lbl'>{html.escape(lbl)}</div>"
        f"<div class='val'>{html.escape(val)}</div><div class='sub'>{html.escape(sub)}</div></div>"
        for lbl, val, sub in cards
    )

    by_month = stats.get("by_month") or []
    max_m = max([c for _, c in by_month] or [1])
    month_bars = "".join(
        f"<div class='bar-col' title='{html.escape(ym)}: {cnt:,}'>"
        f"<div class='bar-fill' style='height:{max(2, round(cnt / max_m * 100))}%'></div>"
        f"<div class='bar-lbl'>{html.escape(ym[2:])}</div></div>"
        for ym, cnt in by_month
    )

    by_hour = stats.get("by_hour") or [0] * 24
    max_h = max(by_hour or [1]) or 1
    hour_bars = "".join(
        f"<div class='bar-col' title='{hr:02d}:00 — {cnt:,}'>"
        f"<div class='bar-fill' style='height:{max(2, round(cnt / max_h * 100))}%'></div>"
        f"<div class='bar-lbl'>{f'{hr:02d}' if hr % 3 == 0 else ''}</div></div>"
        for hr, cnt in enumerate(by_hour)
    )

    wd_names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    by_wd = stats.get("by_weekday") or [0] * 7
    max_wd = max(by_wd or [1]) or 1
    wd_bars = "".join(
        f"<div class='bar-col' title='{wd_names[i]}: {cnt:,}'>"
        f"<div class='bar-fill' style='height:{max(2, round(cnt / max_wd * 100))}%'></div>"
        f"<div class='bar-lbl'>{wd_names[i]}</div></div>"
        for i, cnt in enumerate(by_wd)
    )

    def _rank_rows(rows: list[tuple[str, str, int]]) -> str:
        if not rows:
            return "<p class='muted'>None</p>"
        mx = max(r[2] for r in rows) or 1
        return "".join(
            f"<div class='rrow'><div class='rname'>{html.escape(name)}"
            f"<span class='muted'>{html.escape(sub)}</span></div>"
            f"<div class='rbar-w'><div class='rbar' style='width:{round(cnt / mx * 100)}%'></div></div>"
            f"<div class='rcnt'>{cnt:,}</div></div>"
            for name, sub, cnt in rows
        )

    top_ch_html = _rank_rows([
        (f"{'@' if c['is_dm'] else '#'}{c['name']}", f" ({c['guild_name']})" if c.get("guild_name") else "", c["message_count"])
        for c in (stats.get("top_channels") or [])[:12]
    ])
    top_srv_html = _rank_rows([
        (s["name"], f" ({s['channel_count']} ch)", s["message_count"])
        for s in (stats.get("top_servers") or [])[:12]
    ])

    words_html = "".join(
        f"<span class='pill'>{html.escape(w)} <span class='muted'>({c:,})</span></span>"
        for w, c in (stats.get("top_words") or [])
    )
    phrases_html = "".join(
        f"<span class='pill'>{html.escape(p)} <span class='muted'>({c:,})</span></span>"
        for p, c in (stats.get("top_phrases") or [])
    )
    emojis_html = "".join(
        f"<span class='pill'>{html.escape(e['label'])} <span class='muted'>({e['count']:,})</span></span>"
        for e in (stats.get("top_emojis") or [])
    )
    domains_html = "".join(
        f"<span class='pill'>{html.escape(d)} <span class='muted'>({c:,})</span></span>"
        for d, c in (stats.get("top_domains") or [])
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>{html.escape(title)}</title>
<style>
  body{{background:#1e1f22;color:#f2f3f5;font-family:Segoe UI,system-ui,sans-serif;margin:0;padding:28px 20px;}}
  .wrap{{max-width:1040px;margin:0 auto;}}
  .hero{{background:linear-gradient(135deg,#5865f2,#3c45a5);border-radius:14px;padding:24px 28px;margin-bottom:20px;}}
  .hero h1{{margin:0 0 6px;font-size:26px;}}
  .hero p{{margin:0;opacity:.9;font-size:14px;}}
  .grid{{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:18px;}}
  .two{{display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:16px;margin-bottom:16px;}}
  .card{{background:#2b2d31;border:1px solid #3f4147;border-radius:10px;padding:16px;margin-bottom:16px;}}
  .card h2{{margin:0 0 12px;font-size:15px;}}
  .stat .lbl{{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#949ba4;}}
  .stat .val{{font-size:24px;font-weight:700;margin-top:4px;}}
  .stat .sub{{font-size:12px;color:#949ba4;margin-top:3px;}}
  .muted{{color:#949ba4;}}
  .bars{{display:flex;align-items:flex-end;gap:4px;height:150px;padding-top:12px;overflow-x:auto;}}
  .bar-col{{flex:1;min-width:12px;height:100%;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;}}
  .bar-fill{{width:100%;background:#5865f2;border-radius:3px 3px 0 0;min-height:2px;}}
  .bar-lbl{{font-size:10px;color:#949ba4;margin-top:4px;}}
  .rrow{{display:flex;align-items:center;gap:10px;padding:4px 0;}}
  .rname{{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;}}
  .rbar-w{{width:110px;height:8px;background:#1e1f22;border-radius:99px;overflow:hidden;}}
  .rbar{{height:100%;background:#5865f2;}}
  .rcnt{{width:58px;text-align:right;font-family:monospace;font-size:12px;color:#949ba4;}}
  .pills{{display:flex;flex-wrap:wrap;gap:6px;}}
  .pill{{background:#383a40;border:1px solid #3f4147;border-radius:99px;padding:4px 10px;font-size:12px;}}
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <h1>{html.escape(title)}</h1>
    <p>{html.escape(subtitle)} · Timezone: {html.escape(tz_label)} · Generated locally by Discord Data Package Explorer</p>
  </div>
  <div class="grid">{cards_html}</div>
  <div class="two">
    <div class="card"><h2>Messages Over Time (Monthly)</h2><div class="bars">{month_bars or "<p class='muted'>No data</p>"}</div></div>
    <div class="card"><h2>Activity by Hour ({html.escape(tz_label)})</h2><div class="bars">{hour_bars}</div></div>
  </div>
  <div class="card"><h2>Activity by Day of Week</h2><div class="bars">{wd_bars}</div></div>
  <div class="two">
    <div class="card"><h2>Top Channels</h2>{top_ch_html}</div>
    <div class="card"><h2>Top Servers</h2>{top_srv_html}</div>
  </div>
  <div class="two">
    <div class="card"><h2>Most Used Words</h2><div class="pills">{words_html or "<span class='muted'>None</span>"}</div></div>
    <div class="card"><h2>Most Used Phrases</h2><div class="pills">{phrases_html or "<span class='muted'>None</span>"}</div></div>
  </div>
  <div class="two">
    <div class="card"><h2>Top Emojis</h2><div class="pills">{emojis_html or "<span class='muted'>None</span>"}</div></div>
    <div class="card"><h2>Top Shared Domains</h2><div class="pills">{domains_html or "<span class='muted'>None</span>"}</div></div>
  </div>
</div>
</body>
</html>"""

UNFURL_ALLOWED_HOSTS = {
    "tenor.com",
    "www.tenor.com",
    "giphy.com",
    "www.giphy.com",
    "media.giphy.com",
    "imgur.com",
    "www.imgur.com",
    "klipy.com",
    "www.klipy.com",
}
_UNFURL_CACHE: dict[str, dict[str, Any]] = STATE.store.load_unfurl_cache()
_UNFURL_CACHE_MAX = 2000
_UNFURL_LOCK = threading.Lock()


def _is_http_url(url: str | None) -> bool:
    if not url:
        return False
    parsed = urllib.parse.urlparse(url.strip())
    return parsed.scheme in ("http", "https") and bool(parsed.netloc)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Only allow redirects to allowed GIF host domains over HTTP(S)."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        parsed = urllib.parse.urlparse(newurl)
        host = (parsed.hostname or "").lower()
        if parsed.scheme not in ("http", "https") or host not in UNFURL_ALLOWED_HOSTS:
            raise urllib.error.HTTPError(newurl, code, "Redirect to disallowed host blocked", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_UNFURL_OPENER = urllib.request.build_opener(_SafeRedirectHandler())


def _cache_unfurl(url: str, result: dict[str, Any]) -> None:
    with _UNFURL_LOCK:
        if len(_UNFURL_CACHE) >= _UNFURL_CACHE_MAX:
            _UNFURL_CACHE.pop(next(iter(_UNFURL_CACHE)))
        _UNFURL_CACHE[url] = result
        if result.get("ok"):
            try:
                STATE.store.save_unfurl_cache(_UNFURL_CACHE, max_entries=_UNFURL_CACHE_MAX)
            except Exception:
                pass


def _unfurl_gif_url(url: str) -> dict[str, Any]:
    """Resolve Tenor / Giphy / Imgur page URLs to direct GIF/MP4 media URLs."""
    with _UNFURL_LOCK:
        if url in _UNFURL_CACHE:
            return _UNFURL_CACHE[url]

    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or host not in UNFURL_ALLOWED_HOSTS:
        return {"ok": False, "error": "Host not supported"}

    result: dict[str, Any] = {"ok": False, "url": url}

    # Fast path for Giphy page URLs: https://giphy.com/gifs/...-<id>
    if "giphy.com" in host and "/gifs/" in parsed.path:
        slug = parsed.path.rstrip("/").split("/")[-1]
        gid = slug.split("-")[-1] if "-" in slug else slug
        if re.fullmatch(r"[A-Za-z0-9]+", gid):
            result = {
                "ok": True,
                "url": url,
                "media_url": f"https://i.giphy.com/media/{gid}/giphy.gif",
                "media_type": "image",
            }
            _cache_unfurl(url, result)
            return result

    def _fetch_html(target: str, ua: str) -> str:
        req = urllib.request.Request(
            target,
            headers={
                "User-Agent": ua,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Encoding": "gzip, identity",
                "Accept-Language": "en-US,en;q=0.9",
            },
        )
        with _UNFURL_OPENER.open(req, timeout=8) as resp:
            data = resp.read(400_000)
            if resp.headers.get("Content-Encoding", "").lower() == "gzip":
                try:
                    data = gzip.decompress(data)
                except Exception:
                    pass
            return data.decode("utf-8", errors="replace")

    def _extract_media(raw: str) -> dict[str, Any] | None:
        metas: dict[str, str] = {}
        for m in re.finditer(r"<meta\s+([^>]+)>", raw, re.IGNORECASE):
            attrs = m.group(1)
            prop = re.search(r'(?:property|name)=["\']([^"\']+)["\']', attrs, re.IGNORECASE)
            cont = re.search(r'content=["\']([^"\']+)["\']', attrs, re.IGNORECASE)
            if prop and cont:
                key = prop.group(1).lower()
                if key not in metas:
                    metas[key] = html.unescape(cont.group(1))

        video_url = (
            metas.get("og:video:secure_url")
            or metas.get("og:video:url")
            or metas.get("og:video")
            or metas.get("twitter:player:stream")
        )
        image_url = (
            metas.get("og:image:secure_url")
            or metas.get("og:image:url")
            or metas.get("og:image")
            or metas.get("twitter:image")
        )

        if _is_http_url(image_url) and image_url.lower().split("?")[0].endswith((".gif", ".webp")):
            return {"ok": True, "url": url, "media_url": image_url, "media_type": "image"}
        if _is_http_url(video_url) and any(video_url.lower().split("?")[0].endswith(ext) for ext in (".mp4", ".webm")):
            return {"ok": True, "url": url, "media_url": video_url, "media_type": "video"}

        # Direct CDN URL fallbacks inside HTML / hydrated JSON (Tenor, Klipy, Giphy)
        for pattern, mtype in (
            (r"https://(?:media\d*\.tenor\.com|static\d*\.klipy\.com|media\d*\.klipy\.com)/[^\s\"'<>\\]+\.gif", "image"),
            (r"https://(?:media\d*\.tenor\.com|static\d*\.klipy\.com|media\d*\.klipy\.com)/[^\s\"'<>\\]+\.webp", "image"),
            (r"https://(?:media\d*\.tenor\.com|static\d*\.klipy\.com|media\d*\.klipy\.com)/[^\s\"'<>\\]+\.mp4", "video"),
        ):
            match = re.search(pattern, raw)
            if match:
                return {"ok": True, "url": url, "media_url": match.group(0), "media_type": mtype}

        if _is_http_url(image_url):
            return {"ok": True, "url": url, "media_url": image_url, "media_type": "image"}
        return None

    user_agents = [
        "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    ]
    last_err = ""
    for ua in user_agents:
        try:
            raw = _fetch_html(url, ua)
            extracted = _extract_media(raw)
            if extracted:
                result = extracted
                break
        except Exception as exc:
            last_err = str(exc)

    if not result.get("ok") and last_err:
        result = {"ok": False, "url": url, "error": last_err}

    _cache_unfurl(url, result)
    return result


def _pick_path_dialog(mode: str = "file") -> str:
    """Open a native file/folder picker dialog via tkinter (best-effort)."""
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        if mode == "folder":
            selected = filedialog.askdirectory(title="Select extracted Discord Data Package folder")
        else:
            selected = filedialog.askopenfilename(
                title="Select Discord Data Package (.zip)",
                filetypes=[("ZIP archives", "*.zip"), ("All files", "*.*")],
            )
        root.destroy()
        return selected or ""
    except Exception:
        return ""


class RequestHandler(BaseHTTPRequestHandler):
    server_version = "DiscordPackageExplorer/1.0"

    def log_message(self, format: str, *args: Any) -> None:
        # Quiet logging for static assets, show API errors
        if args and isinstance(args[0], str) and "/api/" in args[0]:
            super().log_message(format, *args)

    def _send_json(self, data: Any, status: int = 200) -> None:
        payload = json.dumps(data, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def _send_bytes(self, data: bytes, content_type: str, status: int = 200) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self) -> dict[str, Any]:
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            raise ValueError("Invalid Content-Length header")
        if length <= 0:
            return {}
        if length > 100 * 1024 * 1024:
            raise ValueError("Request body exceeds 100 MB limit")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def _require_pkg(self) -> DiscordPackage | None:
        if STATE.package is None:
            self._send_json({"error": "No package loaded"}, status=400)
            return None
        return STATE.package

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        def qget(key: str, default: str = "") -> str:
            vals = qs.get(key)
            return vals[0] if vals else default

        def qint(key: str, default: int) -> int:
            try:
                return int(qget(key, str(default)))
            except ValueError:
                return default

        if path.startswith("/api/"):
            try:
                self._handle_api_get(path, qget, qint)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)
            return

        # Serve static files
        if path == "/" or path == "":
            file_path = STATIC_DIR / "index.html"
        else:
            rel = path.lstrip("/")
            file_path = (STATIC_DIR / rel).resolve()
            if not file_path.is_relative_to(STATIC_DIR.resolve()):
                self.send_error(HTTPStatus.FORBIDDEN)
                return

        if not file_path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND)
            return

        mime, _ = mimetypes.guess_type(str(file_path))
        self._send_bytes(file_path.read_bytes(), mime or "application/octet-stream")

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/load":
            try:
                body = self._read_json_body()
                pkg_path = (body.get("path") or "").strip().strip('"').strip("'")
                if not pkg_path:
                    self._send_json({"error": "Please provide a path to package.zip or extracted folder."}, status=400)
                    return
                with STATE.lock:
                    summary = STATE.load(pkg_path)
                    settings = dict(STATE.settings)
                recent_packages = [
                    {"path": p, "exists": Path(p).exists()}
                    for p in settings.get("recent_packages", [])
                ]
                self._send_json({
                    "ok": True,
                    "summary": summary,
                    "settings": settings,
                    "recent_packages": recent_packages,
                })
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if parsed.path == "/api/merge-package":
            try:
                body = self._read_json_body()
                pkg_path = (body.get("path") or "").strip().strip('"').strip("'")
                if not pkg_path:
                    self._send_json({"error": "Please provide a path to package.zip or extracted folder."}, status=400)
                    return
                with STATE.lock:
                    pkg = self._require_pkg()
                    if pkg is None:
                        return
                    res = pkg.merge_package(pkg_path)
                    if "error" not in res:
                        merges = STATE.store.load_all_merges(pkg.get_package_key())
                        if merges:
                            pkg.apply_persisted_merges(merges)
                        STATE.settings = STATE.store.add_recent_package(res["source_path"])
                        res["summary"] = pkg.get_summary()
                        res["settings"] = dict(STATE.settings)
                        res["recent_packages"] = [
                            {"path": p, "exists": Path(p).exists()}
                            for p in STATE.settings.get("recent_packages", [])
                        ]
                if "error" in res:
                    self._send_json(res, status=400)
                else:
                    self._send_json(res)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if parsed.path == "/api/settings":
            try:
                body = self._read_json_body()
                updated = STATE.update_settings(
                    timezone=body.get("timezone"),
                    ignored_words=body.get("ignored_words"),
                    add_ignored=body.get("add_ignored"),
                    remove_ignored=body.get("remove_ignored"),
                    remove_recent=body.get("remove_recent"),
                )
                with STATE.lock:
                    summary = STATE.package.get_summary() if STATE.package is not None else None
                self._send_json({
                    "ok": True,
                    "settings": updated,
                    "local_tz_label": get_local_tz_label(),
                    "summary": summary,
                })
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if parsed.path.startswith("/api/channels/") and parsed.path.endswith("/import"):
            try:
                cid = urllib.parse.unquote(parsed.path[len("/api/channels/") : -len("/import")])
                body = self._read_json_body()
                raw_text = body.get("content") or ""
                filename = body.get("filename") or ""
                author_name = body.get("author") or ""
                if not raw_text.strip():
                    self._send_json({"error": "Uploaded file is empty"}, status=400)
                    return
                with STATE.lock:
                    pkg = self._require_pkg()
                    if pkg is None:
                        return
                    res = pkg.import_channel_messages(cid, raw_text, filename=filename, author_name=author_name)
                    if "error" not in res:
                        STATE.store.save_channel_merges(
                            pkg.get_package_key(),
                            cid,
                            pkg.get_imported_messages(cid),
                        )
                if "error" in res:
                    self._send_json(res, status=400)
                else:
                    self._send_json(res)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if parsed.path.startswith("/api/channels/") and parsed.path.endswith("/clear-imports"):
            try:
                cid = urllib.parse.unquote(parsed.path[len("/api/channels/") : -len("/clear-imports")])
                with STATE.lock:
                    pkg = self._require_pkg()
                    if pkg is None:
                        return
                    res = pkg.clear_imported_messages(cid)
                    if "error" not in res:
                        STATE.store.clear_channel_merges(pkg.get_package_key(), cid)
                if "error" in res:
                    self._send_json(res, status=400)
                else:
                    self._send_json(res)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        self._send_json({"error": "Not found"}, status=404)

    def _handle_api_get(self, path: str, qget: Any, qint: Any) -> None:
        if path == "/api/status":
            with STATE.lock:
                loaded = STATE.package is not None
                summary = STATE.package.get_summary() if loaded and STATE.package else None
                settings = dict(STATE.settings)
            recent_packages = [
                {"path": p, "exists": Path(p).exists()}
                for p in settings.get("recent_packages", [])
            ]
            self._send_json({
                "loaded": loaded,
                "summary": summary,
                "settings": settings,
                "local_tz_label": get_local_tz_label(),
                "recent_packages": recent_packages,
                "suggestions": find_default_packages(),
            })
            return

        if path == "/api/settings":
            with STATE.lock:
                settings = dict(STATE.settings)
            self._send_json({
                "settings": settings,
                "local_tz_label": get_local_tz_label(),
            })
            return

        if path == "/api/pick":
            mode = qget("mode", "file")
            selected = _pick_path_dialog(mode)
            self._send_json({"path": selected})
            return

        if path == "/api/unfurl":
            target_url = qget("url", "").strip()
            if not target_url:
                self._send_json({"ok": False, "error": "Missing url"}, status=400)
                return
            self._send_json(_unfurl_gif_url(target_url))
            return

        with STATE.lock:
            pkg = self._require_pkg()
            if pkg is None:
                return

            if path == "/api/summary":
                year_raw = qget("year", "").strip()
                year_val = int(year_raw) if year_raw.isdigit() else None
                self._send_json(pkg.get_summary(year=year_val))
                return

            if path == "/api/stats":
                year_raw = qget("year", "").strip()
                year_val = int(year_raw) if year_raw.isdigit() else None
                cid = qget("channel_id", "").strip() or None
                stats = pkg.compute_stats(year=year_val, channel_id=cid)
                self._send_json(stats)
                return

            if path == "/api/stats/export":
                year_raw = qget("year", "").strip()
                year_val = int(year_raw) if year_raw.isdigit() else None
                stats = pkg.compute_stats(year=year_val, channel_id=None)
                tz_spec = STATE.settings.get("timezone", "local")
                tz_label = get_local_tz_label() if tz_spec == "local" else tz_spec
                doc = _render_wrapped_html(pkg, stats, tz_label)
                payload = doc.encode("utf-8")
                fname = f"discord_wrapped_{year_val}.html" if year_val else "discord_overview_all_time.html"
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            if path == "/api/media":
                data = pkg.get_media_items(
                    channel_id=qget("channel_id", "").strip(),
                    media_type=qget("type", "all"),
                    kind=qget("kind", "all"),
                    query=qget("q", ""),
                    date_from=qget("from", ""),
                    date_to=qget("to", ""),
                    offset=max(0, qint("offset", 0)),
                    limit=min(200, max(1, qint("limit", 60))),
                )
                self._send_json(data)
                return

            if path == "/api/avatar":
                if not pkg.avatar_relpath:
                    self.send_error(HTTPStatus.NOT_FOUND)
                    return
                data = pkg.source.read_bytes(pkg.avatar_relpath)
                mime, _ = mimetypes.guess_type(pkg.avatar_relpath)
                self._send_bytes(data, mime or "image/png")
                return

            if path == "/api/channels":
                channels = pkg.list_channels(
                    kind=qget("kind", "all"),
                    query=qget("q", ""),
                    guild_id=qget("guild_id", ""),
                )
                self._send_json({"channels": channels})
                return

            if path.startswith("/api/channels/") and path.endswith("/export"):
                cid = urllib.parse.unquote(path[len("/api/channels/") : -len("/export")])
                fmt = qget("format", "txt").lower()
                channel = pkg.channels.get(cid)
                if not channel:
                    self._send_json({"error": "Channel not found"}, status=404)
                    return

                msgs = pkg.messages_by_channel.get(cid, [])
                author = (
                    pkg.account.get("global_name")
                    or pkg.account.get("username")
                    or "You"
                )
                safe_cid = re.sub(r"[^a-zA-Z0-9._-]+", "_", cid).strip("_") or "channel"
                safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "_", channel["name"]).strip("_") or safe_cid
                prefix = "dm" if channel["is_dm"] else "channel"

                if fmt == "json":
                    payload = json.dumps(
                        {
                            "channel": channel,
                            "author": {
                                "id": pkg.account.get("id"),
                                "username": pkg.account.get("username"),
                                "global_name": pkg.account.get("global_name"),
                            },
                            "message_count": len(msgs),
                            "messages": msgs,
                        },
                        ensure_ascii=False,
                        indent=2,
                    ).encode("utf-8")
                    filename = f"{prefix}_{safe_name}_{safe_cid}.json"
                    ctype = "application/json; charset=utf-8"
                elif fmt == "html":
                    rows = []
                    for m in msgs:
                        msg_author = m.get("author") or author
                        ts_disp = format_timestamp_tz(m["timestamp"], pkg.tz_spec)
                        body = html.escape(m["content"]).replace("\n", "<br>")
                        atts = "".join(
                            (
                                f'<div><a href="{html.escape(a)}" target="_blank" rel="noopener">{html.escape(a)}</a></div>'
                                if _is_http_url(a)
                                else f"<div>{html.escape(a)}</div>"
                            )
                            for a in m["attachments"]
                        )
                        rows.append(
                            f'<div class="msg"><div class="head"><strong>{html.escape(msg_author)}</strong>'
                            f' <span class="ts">{html.escape(ts_disp)}</span></div>'
                            f'<div class="body">{body or "<em>(no text)</em>"}</div>'
                            f'{f"<div class=att>{atts}</div>" if atts else ""}</div>'
                        )
                    doc = (
                        "<!DOCTYPE html><html lang='en'><head><meta charset='UTF-8'>"
                        f"<title>{html.escape(channel['name'])} — Export</title>"
                        "<style>body{background:#313338;color:#f2f3f5;font-family:Segoe UI,sans-serif;max-width:860px;margin:24px auto;padding:0 16px;}"
                        "h1{margin:0 0 4px;}p.meta{color:#949ba4;margin:0 0 20px;}"
                        ".msg{background:#2b2d31;border-radius:8px;padding:10px 14px;margin-bottom:8px;}"
                        ".ts{color:#949ba4;font-size:12px;font-family:monospace;margin-left:8px;}"
                        ".body{margin-top:4px;word-break:break-word;}.att{margin-top:6px;font-size:12px;}a{color:#00a8fc;}</style>"
                        f"</head><body><h1>{html.escape(channel['name'])}</h1>"
                        f"<p class='meta'>Channel ID: {html.escape(cid)} · {len(msgs)} messages</p>"
                        f"{''.join(rows)}</body></html>"
                    )
                    payload = doc.encode("utf-8")
                    filename = f"{prefix}_{safe_name}_{safe_cid}.html"
                    ctype = "text/html; charset=utf-8"
                else:
                    lines = [
                        f"Conversation: {channel['name']}",
                        f"Channel ID: {cid}",
                        f"Type: {channel['type']}",
                        f"Messages: {len(msgs)}",
                        "=" * 60,
                        "",
                    ]
                    for m in msgs:
                        msg_author = m.get("author") or author
                        ts_disp = format_timestamp_tz(m["timestamp"], pkg.tz_spec)
                        lines.append(f"[{ts_disp}] {msg_author}: {m['content']}")
                        for a in m["attachments"]:
                            lines.append(f"  [Attachment] {a}")
                    payload = ("\n".join(lines) + "\n").encode("utf-8")
                    filename = f"{prefix}_{safe_name}_{safe_cid}.txt"
                    ctype = "text/plain; charset=utf-8"

                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            if path.startswith("/api/channels/") and path.endswith("/messages"):
                cid = urllib.parse.unquote(path[len("/api/channels/") : -len("/messages")])
                data = pkg.get_channel_messages(
                    channel_id=cid,
                    offset=max(0, qint("offset", 0)),
                    limit=min(500, max(1, qint("limit", 100))),
                    query=qget("q", ""),
                    has_attachments=qget("attachments", "0") in ("1", "true", "yes"),
                    date_from=qget("from", ""),
                    date_to=qget("to", ""),
                    order=qget("order", "desc"),
                    around_id=qget("around", "").strip(),
                )
                self._send_json(data)
                return

            if path == "/api/search":
                data = pkg.search_messages(
                    query=qget("q", ""),
                    channel_id=qget("channel_id", ""),
                    guild_id=qget("guild_id", ""),
                    kind=qget("kind", "all"),
                    has_attachments=qget("attachments", "0") in ("1", "true", "yes"),
                    date_from=qget("from", ""),
                    date_to=qget("to", ""),
                    offset=max(0, qint("offset", 0)),
                    limit=min(200, max(1, qint("limit", 50))),
                )
                self._send_json(data)
                return

            if path == "/api/servers":
                servers = sorted(
                    pkg.servers.values(),
                    key=lambda s: (s["message_count"], s["name"].lower()),
                    reverse=True,
                )
                self._send_json({"servers": servers})
                return

            if path.startswith("/api/servers/"):
                sid = urllib.parse.unquote(path[len("/api/servers/") :])
                self._send_json(pkg.get_server_detail(sid))
                return

            if path == "/api/account":
                self._send_json({
                    "account": pkg.account,
                    "has_avatar": pkg.avatar_relpath is not None,
                    "user_directory_size": len(pkg.user_directory),
                })
                return

            if path == "/api/ads":
                self._send_json({"ads": pkg.ads})
                return

            if path == "/api/activities":
                self._send_json({"activities": pkg.activities})
                return

            if path == "/api/activity":
                self._send_json({"files": pkg.activity_files})
                return

            if path == "/api/activity/insights":
                max_lines = 0
                tz = pkg.tz_spec
                cache_key = f"{pkg.get_package_key()}_{pkg.get_activity_signature()}_{tz}_{max_lines}"
                cached = STATE.store.load_activity_cache(cache_key)
                if cached is not None:
                    self._send_json({**cached, "cached": True, "elapsed_ms": 0})
                    return
                data = pkg.compute_activity_insights(max_lines_per_file=max_lines)
                STATE.store.save_activity_cache(cache_key, data)
                self._send_json(data)
                return

            if path == "/api/activity/events":
                rel = qget("path", "")
                data = pkg.read_activity_events(
                    relpath=rel,
                    offset=max(0, qint("offset", 0)),
                    limit=min(200, max(1, qint("limit", 50))),
                    event_filter=qget("filter", ""),
                )
                self._send_json(data)
                return

            if path == "/api/tickets":
                self._send_json({"tickets": pkg.support_tickets})
                return

            if path == "/api/files":
                self._send_json({"files": pkg.list_raw_files(prefix=qget("prefix", ""))})
                return

            if path == "/api/file":
                rel = qget("path", "")
                self._send_json(pkg.read_raw_file(rel))
                return

            if path == "/api/file/raw":
                rel = qget("path", "")
                if not pkg.source.exists(rel):
                    self.send_error(HTTPStatus.NOT_FOUND)
                    return
                data = pkg.source.read_bytes(rel)
                mime, _ = mimetypes.guess_type(rel)
                self._send_bytes(data, mime or "application/octet-stream")
                return

        self._send_json({"error": "Not found"}, status=404)


def main() -> None:
    ap = argparse.ArgumentParser(description="Discord Data Package Explorer")
    ap.add_argument("package", nargs="?", help="Path to package.zip or extracted folder")
    ap.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    ap.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765)")
    ap.add_argument("--no-browser", action="store_true", help="Do not open browser automatically")
    args = ap.parse_args()

    if args.package:
        print(f"Loading Discord data package: {args.package} ...")
        summary = STATE.load(args.package)
        st = summary["stats"]
        print(
            f"Loaded {st['total_messages']:,} messages across {st['total_channels']:,} channels "
            f"and {st['total_servers']:,} servers."
        )

    server: ThreadingHTTPServer | None = None
    bound_port = args.port
    port_candidates = [args.port] if args.port != 8765 else list(range(8765, 8781))
    last_err: OSError | None = None
    for candidate in port_candidates:
        try:
            server = ThreadingHTTPServer((args.host, candidate), RequestHandler)
            bound_port = candidate
            break
        except OSError as exc:
            last_err = exc
    if server is None:
        raise RuntimeError(f"Could not bind local server on {args.host}:{args.port} ({last_err})")

    url = f"http://{args.host}:{bound_port}"
    print(f"Discord Data Package Explorer running at {url}")
    print("Close this window or press Ctrl+C to stop.")

    if not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        server.server_close()
        if STATE.package is not None:
            STATE.package.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"Error: {exc}")
        if IS_FROZEN:
            try:
                input("Press Enter to exit...")
            except EOFError:
                pass
        raise SystemExit(1)
