"""
Discord Data Package Parser
Supports both .zip archives and extracted directories.
Handles localized folder names (Finnish, English, and content-based fallback),
modern messages.json and legacy messages.csv, and streaming NDJSON activity logs.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import mimetypes
import os
import re
import urllib.parse
import zipfile
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator


# Map localized top-level folder names (lowercased) to canonical keys
FOLDER_ALIASES: dict[str, str] = {
    # English
    "account": "account",
    "messages": "messages",
    "servers": "servers",
    "ads": "ads",
    "activity": "activity",
    "activities": "activities",
    "programs": "programs",
    "support tickets": "support_tickets",
    "support_tickets": "support_tickets",
    "zendesk": "support_tickets",
    # Finnish
    "tili": "account",
    "viestit": "messages",
    "palvelimet": "servers",
    "mainokset": "ads",
    "toiminta": "activity",
    "toiminnot": "activities",
    "tukipyynnöt": "support_tickets",
    "tukipyyntö": "support_tickets",
    "tukipyynnot": "support_tickets",
    # Common European locales (bonus)
    "konto": "account",
    "nachrichten": "messages",
    "compte": "account",
    "serveurs": "servers",
    "cuenta": "account",
    "mensajes": "messages",
    "servidores": "servers",
    "meddelanden": "messages",
    "servrar": "servers",
}

CHANNEL_TYPE_LABELS: dict[str, str] = {
    "0": "Text Channel",
    "1": "DM",
    "2": "Voice Channel",
    "3": "Group DM",
    "4": "Category",
    "5": "Announcement",
    "10": "Announcement Thread",
    "11": "Public Thread",
    "12": "Private Thread",
    "13": "Stage Channel",
    "15": "Forum",
    "16": "Media",
    "GUILD_TEXT": "Text Channel",
    "DM": "DM",
    "GUILD_VOICE": "Voice Channel",
    "GROUP_DM": "Group DM",
    "GUILD_CATEGORY": "Category",
    "GUILD_ANNOUNCEMENT": "Announcement",
    "GUILD_NEWS": "Announcement",
    "ANNOUNCEMENT_THREAD": "Announcement Thread",
    "PUBLIC_THREAD": "Public Thread",
    "PRIVATE_THREAD": "Private Thread",
    "GUILD_STAGE_VOICE": "Stage Channel",
    "GUILD_FORUM": "Forum",
}


class PackageSource:
    """Unified read-only interface over either a ZIP file or an extracted folder."""

    def __init__(self, path: str | Path):
        self.path = Path(path).resolve()
        if not self.path.exists():
            raise FileNotFoundError(f"Package path not found: {self.path}")

        self.is_zip = self.path.is_file() and zipfile.is_zipfile(self.path)
        if not self.is_zip and not self.path.is_dir():
            raise ValueError(f"Path must be a .zip file or a directory: {self.path}")

        self._zip: zipfile.ZipFile | None = None
        self._root_prefix: str = ""
        self._files: list[str] = []
        self._file_map: dict[str, str] = {}  # normalized relpath -> actual zip/fs key

        if self.is_zip:
            self._zip = zipfile.ZipFile(self.path, "r")
            raw_names = [
                info.filename
                for info in self._zip.infolist()
                if not info.is_dir() and not info.filename.startswith("__MACOSX/")
            ]
            self._root_prefix = self._detect_zip_root_prefix(raw_names)
            for name in raw_names:
                rel = name[len(self._root_prefix):] if self._root_prefix else name
                rel = rel.replace("\\", "/").lstrip("/")
                if rel:
                    self._files.append(rel)
                    self._file_map[rel] = name
        else:
            # Handle case where extracted folder has a single nested wrapper folder
            base = self._detect_dir_root(self.path)
            self._base_dir = base
            for root, _, filenames in os.walk(base):
                for fn in filenames:
                    full = Path(root) / fn
                    rel = full.relative_to(base).as_posix()
                    self._files.append(rel)
                    self._file_map[rel] = str(full)

        self._files.sort()

    @staticmethod
    def _detect_zip_root_prefix(names: list[str]) -> str:
        """If all files inside the zip live under a single wrapper directory, strip it."""
        if not names:
            return ""
        top_segments = {n.split("/", 1)[0] for n in names if "/" in n}
        has_root_files = any("/" not in n for n in names)
        if not has_root_files and len(top_segments) == 1:
            only = next(iter(top_segments))
            if only.lower() not in FOLDER_ALIASES:
                return only + "/"
        return ""

    @staticmethod
    def _detect_dir_root(path: Path) -> Path:
        entries = [p for p in path.iterdir() if not p.name.startswith(".")]
        if len(entries) == 1 and entries[0].is_dir():
            if entries[0].name.lower() not in FOLDER_ALIASES:
                return entries[0]
        return path

    def close(self) -> None:
        if self._zip is not None:
            self._zip.close()
            self._zip = None

    @property
    def files(self) -> list[str]:
        return self._files

    def exists(self, relpath: str) -> bool:
        return relpath in self._file_map

    def read_bytes(self, relpath: str) -> bytes:
        actual = self._file_map[relpath]
        if self.is_zip and self._zip is not None:
            return self._zip.read(actual)
        return Path(actual).read_bytes()

    def read_text(self, relpath: str, max_bytes: int | None = None) -> str:
        actual = self._file_map[relpath]
        if self.is_zip and self._zip is not None:
            with self._zip.open(actual, "r") as f:
                data = f.read(max_bytes) if max_bytes is not None else f.read()
        else:
            with open(actual, "rb") as f:
                data = f.read(max_bytes) if max_bytes is not None else f.read()
        return data.decode("utf-8", errors="replace")

    def open_binary(self, relpath: str) -> Any:
        actual = self._file_map[relpath]
        if self.is_zip and self._zip is not None:
            return self._zip.open(actual, "r")
        return open(actual, "rb")

    def open_text_lines(self, relpath: str) -> Iterator[str]:
        actual = self._file_map[relpath]
        if self.is_zip and self._zip is not None:
            with self._zip.open(actual, "r") as f:
                wrapper = io.TextIOWrapper(f, encoding="utf-8", errors="replace")
                for line in wrapper:
                    yield line
        else:
            with open(actual, "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    yield line

    def file_size(self, relpath: str) -> int:
        actual = self._file_map[relpath]
        if self.is_zip and self._zip is not None:
            return self._zip.getinfo(actual).file_size
        return Path(actual).stat().st_size

    def read_json(self, relpath: str) -> Any:
        text = self.read_text(relpath)
        return json.loads(text)


_URL_RE = re.compile(
    r"(?:https?|ftp|discord)://[^\s<>\"'\]]*"
    r"|\bwww\.[^\s<>\"'\]]+"
    r"|\b(?:[a-z0-9-]+\.)+[a-z]{2,10}/[^\s<>\"'\]]*"
    r"|\b(?:[a-z0-9-]+\.)+(?:com|org|net|gov|edu)\b",
    re.IGNORECASE,
)
_EXTRACT_URL_RE = re.compile(r"https?://[^\s<>\"'\]]+", re.IGNORECASE)
_DISCORD_TAG_RE = re.compile(
    r"<(?:@!?\d+|#\d+|@&\d+|t:\d+(?::[a-zA-Z])?|a?:[a-zA-Z0-9_]+:\d+)>"
)
_CUSTOM_EMOJI_RE = re.compile(r"<(a?):([a-zA-Z0-9_]+):(\d+)>")
_UNICODE_EMOJI_RE = re.compile(
    r"(?:[\U0001F1E6-\U0001F1FF]{2}"
    r"|[\U0001F300-\U0001F9FF\U0001FA00-\U0001FAFF\u2600-\u27BF\u231A-\u23FF]"
    r"(?:\uFE0F)?(?:[\U0001F3FB-\U0001F3FF])?"
    r"(?:\u200D[\U0001F300-\U0001F9FF\U0001FA00-\U0001FAFF\u2600-\u27BF](?:\uFE0F)?(?:[\U0001F3FB-\U0001F3FF])?)*)"
)
_WORD_RE = re.compile(r"[a-zA-ZäöåÄÖÅ0-9']{3,}")
_PHRASE_SPLIT_RE = re.compile(r"[\n.!?,;:()\[\]{}\"/\\|]+")
_PHRASE_TOKEN_RE = re.compile(r"[a-zA-ZäöåÄÖÅ0-9']+")
_TZ_OFFSET_RE = re.compile(r"^UTC([+-])(\d{1,2})(?::(\d{2}))?$", re.IGNORECASE)

_GIF_EXT_RE = re.compile(r"\.gif$", re.IGNORECASE)
_IMAGE_EXT_RE = re.compile(r"\.(png|jpe?g|webp|bmp|avif)$", re.IGNORECASE)
_VIDEO_EXT_RE = re.compile(r"\.(mp4|webm|mov|m4v)$", re.IGNORECASE)
_AUDIO_EXT_RE = re.compile(r"\.(mp3|ogg|wav|flac|m4a)$", re.IGNORECASE)
_GIF_UNFURL_HOSTS = {
    "tenor.com",
    "www.tenor.com",
    "giphy.com",
    "www.giphy.com",
    "imgur.com",
    "www.imgur.com",
    "klipy.com",
    "www.klipy.com",
}

_BASE_STOP_WORDS = {
    "the", "and", "for", "that", "this", "with", "you", "have", "not", "are",
    "but", "was", "just", "like", "what", "from", "your", "they", "can", "all",
    "että", "kun", "oli", "ole", "mutta", "niin", "vain", "tai", "jos", "sen",
    "hän", "olla", "ovat", "nyt", "voi", "mitä", "sitä", "tää", "oon", "ei",
    "ja", "on", "se", "en", "et", "mä", "sä", "ku", "to", "of", "in",
    "is", "it", "be", "at", "so", "we", "me", "my", "no", "ok", "http", "https", "www",
}
_PHRASE_EDGE_STOP = {
    "the", "and", "or", "of", "to", "a", "an", "ja", "tai", "että", "mutta", "kun", "jos",
}


_DM_NAME_PATTERNS = (
    re.compile(r"^Yksityisviesti\s+käyttäjän\s+(.+?)\s+kanssa$", re.IGNORECASE),
    re.compile(r"^Yksityisviesti\s+käyttäjän\s+(.+?)$", re.IGNORECASE),
    re.compile(r"^Yksityisviesti\s+käyttäjälle\s+(.+?)$", re.IGNORECASE),
    re.compile(r"^Yksityisviesti\s*[:\-]\s*(.+?)$", re.IGNORECASE),
    re.compile(r"^Direct\s+Message\s+with\s+(.+?)$", re.IGNORECASE),
    re.compile(r"^DM\s+with\s+(.+?)$", re.IGNORECASE),
)


def _clean_dm_name(name: str) -> str:
    cleaned = name.strip()
    for pat in _DM_NAME_PATTERNS:
        m = pat.match(cleaned)
        if m:
            cleaned = m.group(1).strip()
            break
    if cleaned.endswith("#0"):
        cleaned = cleaned[:-2]
    return cleaned


def _safe_json_loads(text: str) -> Any:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def get_local_tz_label() -> str:
    now_local = datetime.now().astimezone()
    offset = now_local.utcoffset() or timedelta(0)
    total_mins = int(offset.total_seconds() // 60)
    sign = "+" if total_mins >= 0 else "-"
    abs_m = abs(total_mins)
    hrs, mins = divmod(abs_m, 60)
    off_str = f"UTC{sign}{hrs}" if mins == 0 else f"UTC{sign}{hrs}:{mins:02d}"
    return f"Local ({off_str})"


def _resolve_tzinfo(tz_spec: str | None) -> timezone | None:
    """Return a timezone object, or None to mean system local timezone."""
    if not tz_spec or tz_spec.strip().lower() == "local":
        return None
    spec = tz_spec.strip().upper()
    if spec in ("UTC", "GMT", "Z", "UTC+0", "UTC-0", "UTC+00:00"):
        return timezone.utc
    m = _TZ_OFFSET_RE.match(spec)
    if m:
        sign = 1 if m.group(1) == "+" else -1
        hrs = int(m.group(2))
        mins = int(m.group(3) or "0")
        if hrs <= 14 and mins < 60:
            return timezone(timedelta(minutes=sign * (hrs * 60 + mins)))
    return None


def _parse_timestamp(ts: str) -> datetime | None:
    if not ts:
        return None
    ts_clean = ts.strip()
    try:
        dt = datetime.fromisoformat(ts_clean.replace("Z", "+00:00"))
        if dt.tzinfo is not None:
            dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        return dt
    except ValueError:
        pass
    for fmt in (
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M:%S.%f",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M:%S.%f",
    ):
        try:
            return datetime.strptime(ts_clean[:26], fmt)
        except ValueError:
            pass
    return None


def convert_dt_tz(dt: datetime, tz_spec: str | None) -> datetime:
    utc_dt = dt.replace(tzinfo=timezone.utc)
    tzinfo = _resolve_tzinfo(tz_spec)
    if tzinfo is None:
        return utc_dt.astimezone(None)
    return utc_dt.astimezone(tzinfo)


def format_timestamp_tz(ts: str, tz_spec: str | None) -> str:
    if not ts:
        return ""
    dt = _parse_timestamp(ts)
    if not dt:
        return ts
    return convert_dt_tz(dt, tz_spec).strftime("%Y-%m-%d %H:%M:%S")


def _extract_domain(url: str) -> str:
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
        return host
    except Exception:
        return ""


def _classify_url(url: str, is_attachment: bool = False) -> tuple[str, bool, str, str]:
    """Return (media_type, needs_unfurl, filename, domain)."""
    try:
        parsed = urllib.parse.urlparse(url)
        host = (parsed.hostname or "").lower()
        domain = host[4:] if host.startswith("www.") else host
        pathname = parsed.path or ""
        filename = urllib.parse.unquote(pathname.rsplit("/", 1)[-1] or domain or url)
    except Exception:
        host = ""
        domain = ""
        pathname = url
        filename = url

    if _GIF_EXT_RE.search(pathname):
        return ("gif", False, filename, domain)
    if _IMAGE_EXT_RE.search(pathname):
        return ("image", False, filename, domain)
    if _VIDEO_EXT_RE.search(pathname):
        return ("video", False, filename, domain)
    if _AUDIO_EXT_RE.search(pathname):
        return ("audio", False, filename, domain)
    if host in _GIF_UNFURL_HOSTS:
        return ("gif", True, filename, domain)
    if is_attachment:
        return ("file", False, filename, domain)
    return ("link", False, filename, domain)


def _compute_longest_streak(day_set: set[str]) -> dict[str, Any] | None:
    if not day_set:
        return None
    dates = sorted(date.fromisoformat(d) for d in day_set)
    best_len = 1
    best_start = dates[0]
    best_end = dates[0]
    cur_len = 1
    cur_start = dates[0]
    for i in range(1, len(dates)):
        if (dates[i] - dates[i - 1]).days == 1:
            cur_len += 1
        else:
            if cur_len > best_len or (cur_len == best_len and dates[i - 1] > best_end):
                best_len = cur_len
                best_start = cur_start
                best_end = dates[i - 1]
            cur_len = 1
            cur_start = dates[i]
    if cur_len > best_len or (cur_len == best_len and dates[-1] > best_end):
        best_len = cur_len
        best_start = cur_start
        best_end = dates[-1]
    return {
        "days": best_len,
        "start": best_start.isoformat(),
        "end": best_end.isoformat(),
    }


def _normalize_attachments(raw: Any) -> list[str]:
    if not raw:
        return []
    if isinstance(raw, list):
        return [str(x).strip() for x in raw if str(x).strip()]
    if isinstance(raw, str):
        # Attachments in Discord exports are space-separated URLs
        return [part.strip() for part in re.split(r"\s+", raw.strip()) if part.strip()]
    return []


class DiscordPackage:
    """Parsed, indexed representation of a Discord Data Package."""

    def __init__(
        self,
        path: str | Path,
        tz_spec: str = "local",
        ignored_words: set[str] | list[str] | None = None,
    ):
        self.source = PackageSource(path)
        self.source_path = str(self.source.path)
        self.is_zip = self.source.is_zip
        self.tz_spec = tz_spec or "local"
        self.ignored_words: set[str] = {
            str(w).strip().lower() for w in (ignored_words or []) if str(w).strip()
        }

        # Discovered top-level section -> actual folder name in package
        self.sections: dict[str, str] = {}
        self._detect_sections()

        # Parsed data stores
        self.account: dict[str, Any] = {}
        self.avatar_relpath: str | None = None
        self.servers: dict[str, dict[str, Any]] = {}
        self.channels: dict[str, dict[str, Any]] = {}
        self.messages_by_channel: dict[str, list[dict[str, Any]]] = {}
        self.ads: dict[str, Any] = {}
        self.activities: list[dict[str, Any]] = []
        self.activity_files: list[dict[str, Any]] = []
        self.support_tickets: list[dict[str, Any]] = []
        self.readme_text: str = ""
        self.stats: dict[str, Any] = {}

        # User ID -> display name cache (from account relationships & user.json)
        self.user_directory: dict[str, str] = {}
        self.extra_sources: list[str] = []
        self._activity_insights_cache: dict[tuple[str, int], dict[str, Any]] = {}
        self._stats_cache: dict[tuple[Any, ...], dict[str, Any]] = {}
        self._search_index: list[tuple[Any, ...]] | None = None
        self._media_index: list[tuple[str, str, dict[str, Any]]] | None = None
        self._media_by_channel: dict[str, list[tuple[str, str, dict[str, Any]]]] | None = None

        self._parse_all()

    def _invalidate_caches(self) -> None:
        self._stats_cache.clear()
        self._activity_insights_cache.clear()
        self._search_index = None
        self._media_index = None
        self._media_by_channel = None

    def get_package_key(self) -> str:
        uid = str(self.account.get("id") or "").strip()
        if uid:
            return f"user_{uid}"
        digest = hashlib.sha256(self.source_path.encode("utf-8", errors="ignore")).hexdigest()[:16]
        return f"pkg_{digest}"

    def close(self) -> None:
        self.source.close()

    def _detect_sections(self) -> None:
        top_dirs: dict[str, list[str]] = defaultdict(list)
        for f in self.source.files:
            if "/" in f:
                top, rest = f.split("/", 1)
                top_dirs[top].append(rest)
            elif f.lower() in ("readme.txt", "lueminut.txt"):
                try:
                    self.readme_text = self.source.read_text(f, max_bytes=65536)
                except Exception:
                    pass

        for folder, subfiles in top_dirs.items():
            key = FOLDER_ALIASES.get(folder.lower())
            if not key:
                # Content-based fallback detection for any language
                joined = "\n".join(subfiles[:200]).lower()
                if "user.json" in subfiles:
                    key = "account"
                elif "channel.json" in joined or "messages.json" in joined or "messages.csv" in joined:
                    key = "messages"
                elif "guild.json" in joined or "audit-log.json" in joined:
                    key = "servers"
                elif "traits.json" in subfiles or "quests_user_status.json" in subfiles:
                    key = "ads"
                elif any(s.startswith(("analytics/", "modeling/", "reporting/", "tns/")) for s in subfiles):
                    key = "activity"
            if key and key not in self.sections:
                self.sections[key] = folder

    def _files_in_section(self, section: str) -> list[str]:
        folder = self.sections.get(section)
        if not folder:
            return []
        prefix = folder + "/"
        return [f for f in self.source.files if f.startswith(prefix)]

    def _parse_all(self) -> None:
        self._parse_account()
        self._parse_servers()
        self._parse_messages()
        self._parse_ads()
        self._parse_activities()
        self._parse_activity_index()
        self._parse_support_tickets()
        self._compute_stats()

    def _parse_account(self) -> None:
        files = self._files_in_section("account")
        if not files:
            return
        folder = self.sections["account"]

        user_file = f"{folder}/user.json"
        if self.source.exists(user_file):
            data = _safe_json_loads(self.source.read_text(user_file))
            if isinstance(data, dict):
                self.account = data
                uid = str(data.get("id", ""))
                uname = data.get("global_name") or data.get("username") or ""
                if uid and uname:
                    self.user_directory[uid] = uname

                # Index relationships (friends, blocked, etc.)
                for rel in data.get("relationships", []) or []:
                    if not isinstance(rel, dict):
                        continue
                    user_obj = rel.get("user") if isinstance(rel.get("user"), dict) else rel
                    rid = str(user_obj.get("id") or rel.get("id") or "")
                    rname = (
                        user_obj.get("global_name")
                        or user_obj.get("username")
                        or rel.get("nickname")
                        or ""
                    )
                    if rid and rname:
                        self.user_directory[rid] = rname

        # Locate avatar image
        for f in files:
            base = f.rsplit("/", 1)[-1].lower()
            if base.startswith("avatar.") and base.endswith((".png", ".jpg", ".jpeg", ".webp", ".gif")):
                self.avatar_relpath = f
                break

    def _parse_servers(self) -> None:
        files = self._files_in_section("servers")
        if not files:
            return
        folder = self.sections["servers"]

        index_map: dict[str, str] = {}
        index_file = f"{folder}/index.json"
        if self.source.exists(index_file):
            raw_idx = _safe_json_loads(self.source.read_text(index_file))
            if isinstance(raw_idx, dict):
                index_map = {str(k): str(v) for k, v in raw_idx.items()}

        by_server: dict[str, list[str]] = defaultdict(list)
        for f in files:
            rel = f[len(folder) + 1:]
            if "/" in rel:
                sid = rel.split("/", 1)[0]
                by_server[sid].append(f)

        all_sids = set(by_server.keys()) | set(index_map.keys())
        for sid in sorted(all_sids):
            sfiles = by_server.get(sid, [])
            guild_info: dict[str, Any] = {"id": sid, "name": index_map.get(sid, f"Server {sid}")}
            audit_count = 0
            extra_files: list[str] = []

            for f in sfiles:
                fname = f.rsplit("/", 1)[-1].lower()
                if fname == "guild.json":
                    gdata = _safe_json_loads(self.source.read_text(f))
                    if isinstance(gdata, dict):
                        guild_info.update(gdata)
                        if gdata.get("name"):
                            guild_info["name"] = gdata["name"]
                elif fname == "audit-log.json":
                    adata = _safe_json_loads(self.source.read_text(f))
                    if isinstance(adata, list):
                        audit_count = len(adata)
                    elif isinstance(adata, dict):
                        audit_count = len(adata.get("audit_log_entries", adata))
                extra_files.append(f)

            self.servers[str(guild_info.get("id", sid))] = {
                "id": str(guild_info.get("id", sid)),
                "folder_id": sid,
                "name": guild_info.get("name") or f"Server {sid}",
                "audit_log_count": audit_count,
                "files": extra_files,
                "message_count": 0,
                "channel_count": 0,
            }

    def _parse_messages(self) -> None:
        files = self._files_in_section("messages")
        if not files:
            return
        folder = self.sections["messages"]

        index_map: dict[str, str] = {}
        index_file = f"{folder}/index.json"
        if self.source.exists(index_file):
            raw_idx = _safe_json_loads(self.source.read_text(index_file))
            if isinstance(raw_idx, dict):
                index_map = {str(k): str(v) for k, v in raw_idx.items()}

        by_chan: dict[str, dict[str, str]] = defaultdict(dict)
        for f in files:
            rel = f[len(folder) + 1:]
            if "/" in rel:
                cid_folder, fname = rel.split("/", 1)
                if "/" not in fname:
                    by_chan[cid_folder][fname.lower()] = f

        my_id = str(self.account.get("id", ""))

        for cid_folder, cfiles in by_chan.items():
            # Strip leading 'c' that Discord puts on channel folders (e.g. c93055209017729024)
            clean_id = cid_folder[1:] if cid_folder.startswith("c") and cid_folder[1:].isdigit() else cid_folder

            meta: dict[str, Any] = {}
            if "channel.json" in cfiles:
                parsed = _safe_json_loads(self.source.read_text(cfiles["channel.json"]))
                if isinstance(parsed, dict):
                    meta = parsed

            cid = str(meta.get("id") or clean_id)
            raw_type = str(meta.get("type", ""))
            type_label = CHANNEL_TYPE_LABELS.get(raw_type, raw_type or "Channel")

            guild_obj = meta.get("guild") if isinstance(meta.get("guild"), dict) else {}
            guild_id = str(guild_obj.get("id", "")) if guild_obj else ""
            guild_name = guild_obj.get("name", "") if guild_obj else ""
            if guild_id and not guild_name and guild_id in self.servers:
                guild_name = self.servers[guild_id]["name"]

            recipients = meta.get("recipients") if isinstance(meta.get("recipients"), list) else []
            recipient_names: list[str] = []
            for r in recipients:
                rid = str(r)
                if rid == my_id:
                    continue
                recipient_names.append(self.user_directory.get(rid, rid))

            # Determine best human-readable channel name
            name = (
                meta.get("name")
                or index_map.get(cid)
                or index_map.get(cid_folder)
                or ""
            )
            is_dm = raw_type in ("1", "3", "DM", "GROUP_DM") or (not guild_id and bool(recipients))
            if is_dm and name:
                name = _clean_dm_name(name)
            if not name:
                if recipient_names:
                    name = ", ".join(recipient_names)
                else:
                    name = f"Channel {cid}"

            # Parse messages (prefer messages.json, fallback to messages.csv)
            messages: list[dict[str, Any]] = []
            if "messages.json" in cfiles:
                raw_msgs = _safe_json_loads(self.source.read_text(cfiles["messages.json"]))
                if isinstance(raw_msgs, list):
                    for m in raw_msgs:
                        if not isinstance(m, dict):
                            continue
                        ts = str(m.get("Timestamp") or m.get("timestamp") or "")
                        content = str(m.get("Contents") if m.get("Contents") is not None else (m.get("contents") or ""))
                        attachments = _normalize_attachments(m.get("Attachments") or m.get("attachments"))
                        messages.append({
                            "id": str(m.get("ID") or m.get("id") or ""),
                            "timestamp": ts,
                            "content": content,
                            "attachments": attachments,
                        })
            elif "messages.csv" in cfiles:
                text = self.source.read_text(cfiles["messages.csv"])
                reader = csv.DictReader(io.StringIO(text))
                for row in reader:
                    ts = str(row.get("Timestamp") or "")
                    content = str(row.get("Contents") or "")
                    attachments = _normalize_attachments(row.get("Attachments"))
                    messages.append({
                        "id": str(row.get("ID") or ""),
                        "timestamp": ts,
                        "content": content,
                        "attachments": attachments,
                    })

            # Sort chronologically oldest -> newest
            messages.sort(key=lambda x: x["timestamp"])

            first_ts = messages[0]["timestamp"] if messages else ""
            last_ts = messages[-1]["timestamp"] if messages else ""
            attachment_count = sum(len(m["attachments"]) for m in messages)

            self.channels[cid] = {
                "id": cid,
                "folder": cid_folder,
                "name": name,
                "type": type_label,
                "is_dm": is_dm,
                "guild_id": guild_id,
                "guild_name": guild_name,
                "recipients": recipients,
                "recipient_names": recipient_names,
                "message_count": len(messages),
                "imported_count": 0,
                "attachment_count": attachment_count,
                "first_timestamp": first_ts,
                "last_timestamp": last_ts,
            }
            self.messages_by_channel[cid] = messages

            if guild_id:
                if guild_id not in self.servers:
                    self.servers[guild_id] = {
                        "id": guild_id,
                        "folder_id": guild_id,
                        "name": guild_name or f"Server {guild_id}",
                        "audit_log_count": 0,
                        "files": [],
                        "message_count": 0,
                        "channel_count": 0,
                    }
                self.servers[guild_id]["message_count"] += len(messages)
                self.servers[guild_id]["channel_count"] += 1

    def _parse_ads(self) -> None:
        files = self._files_in_section("ads")
        for f in files:
            fname = f.rsplit("/", 1)[-1]
            if fname.lower().endswith(".json"):
                parsed = _safe_json_loads(self.source.read_text(f))
                self.ads[fname] = parsed if parsed is not None else self.source.read_text(f, max_bytes=100_000)

    def _parse_activities(self) -> None:
        files = self._files_in_section("activities")
        folder = self.sections.get("activities", "")
        for f in files:
            rel = f[len(folder) + 1:]
            size = self.source.file_size(f)
            self.activities.append({
                "path": f,
                "name": rel,
                "size": size,
            })

    def _parse_activity_index(self) -> None:
        """Index Activity (Toiminta) files without loading huge NDJSON files into RAM."""
        files = self._files_in_section("activity")
        folder = self.sections.get("activity", "")
        for f in files:
            rel = f[len(folder) + 1:]
            category = rel.split("/", 1)[0] if "/" in rel else "general"
            self.activity_files.append({
                "path": f,
                "name": rel,
                "category": category,
                "size": self.source.file_size(f),
            })

    def _parse_support_tickets(self) -> None:
        files = self._files_in_section("support_tickets")
        for f in files:
            if f.lower().endswith(".json"):
                parsed = _safe_json_loads(self.source.read_text(f))
                if isinstance(parsed, list):
                    self.support_tickets.extend(parsed)
                elif isinstance(parsed, dict):
                    if "tickets" in parsed and isinstance(parsed["tickets"], list):
                        self.support_tickets.extend(parsed["tickets"])
                    else:
                        self.support_tickets.append(parsed)

    def _compute_stats(self) -> None:
        self.stats = self.compute_stats(
            year=None,
            tz_spec=self.tz_spec,
            ignored_words=self.ignored_words,
            channel_id=None,
        )

    def refresh_stats(
        self,
        tz_spec: str | None = None,
        ignored_words: set[str] | list[str] | None = None,
    ) -> dict[str, Any]:
        if tz_spec is not None:
            self.tz_spec = tz_spec or "local"
        if ignored_words is not None:
            self.ignored_words = {
                str(w).strip().lower() for w in ignored_words if str(w).strip()
            }
        self._stats_cache.clear()
        self._compute_stats()
        return self.stats

    def compute_stats(
        self,
        year: int | None = None,
        tz_spec: str | None = None,
        ignored_words: set[str] | list[str] | None = None,
        channel_id: str | None = None,
    ) -> dict[str, Any]:
        tz = tz_spec if tz_spec is not None else self.tz_spec
        custom_ignored = (
            {str(w).strip().lower() for w in ignored_words if str(w).strip()}
            if ignored_words is not None
            else self.ignored_words
        )
        cache_key = (channel_id, year, tz, frozenset(custom_ignored))
        cached_stats = self._stats_cache.get(cache_key)
        if cached_stats is not None:
            return cached_stats

        stop_words = _BASE_STOP_WORDS | custom_ignored

        total_messages = 0
        total_attachments = 0
        total_links = 0
        total_words = 0
        dm_messages = 0
        server_messages = 0
        by_month: Counter[str] = Counter()
        by_day: Counter[str] = Counter()
        by_hour = [0] * 24
        by_weekday = [0] * 7
        word_counter: Counter[str] = Counter()
        bigram_counter: Counter[str] = Counter()
        trigram_counter: Counter[str] = Counter()
        emoji_counts: Counter[str] = Counter()
        emoji_meta: dict[str, dict[str, Any]] = {}
        domain_counter: Counter[str] = Counter()
        channel_counts: Counter[str] = Counter()
        server_counts: Counter[str] = Counter()
        server_channels_active: dict[str, set[str]] = defaultdict(set)
        available_years: set[int] = set()
        author_msg_counts: Counter[str] = Counter()
        author_word_counts: Counter[str] = Counter()
        author_is_self: dict[str, bool] = {}

        self_name = (
            self.account.get("global_name")
            or self.account.get("username")
            or "You"
        )

        # Cache per-hour UTC->local conversions (95%+ hit rate, 100% DST-accurate)
        # ts[:13] -> (local_year, "YYYY-MM", "YYYY-MM-DD", local_hour, local_weekday, "YYYY-MM-DD HH")
        hour_cache: dict[str, tuple[int, str, str, int, int, str] | None] = {}

        earliest_key: str | None = None
        latest_key: str | None = None
        earliest_str: str | None = None
        latest_str: str | None = None

        if channel_id is not None:
            if channel_id not in self.channels:
                return {"error": "Channel not found"}
            items_iter = [(channel_id, self.messages_by_channel.get(channel_id, []))]
        else:
            items_iter = list(self.messages_by_channel.items())

        include_imported = channel_id is not None

        for cid, msgs in items_iter:
            ch = self.channels[cid]
            is_dm = ch["is_dm"]
            gid = ch["guild_id"]

            for m in msgs:
                is_imp = bool(m.get("imported"))
                if is_imp and not include_imported:
                    continue

                ts = m["timestamp"]
                hinfo: tuple[int, str, str, int, int, str] | None = None
                if ts:
                    hkey = ts[:13]
                    if hkey in hour_cache:
                        hinfo = hour_cache[hkey]
                    else:
                        raw_dt = _parse_timestamp(ts)
                        if raw_dt is not None:
                            ldt = convert_dt_tz(raw_dt, tz)
                            ymd = f"{ldt.year:04d}-{ldt.month:02d}-{ldt.day:02d}"
                            hinfo = (
                                ldt.year,
                                ymd[:7],
                                ymd,
                                ldt.hour,
                                ldt.weekday(),
                                f"{ymd} {ldt.hour:02d}",
                            )
                        else:
                            hinfo = None
                        hour_cache[hkey] = hinfo

                    if hinfo is not None:
                        available_years.add(hinfo[0])
                        if year is not None and hinfo[0] != year:
                            continue
                    elif year is not None:
                        continue
                elif year is not None:
                    continue

                total_messages += 1
                if is_dm:
                    dm_messages += 1
                else:
                    server_messages += 1
                channel_counts[cid] += 1
                if gid:
                    server_counts[gid] += 1
                    server_channels_active[gid].add(cid)

                atts = m["attachments"]
                if atts:
                    total_attachments += len(atts)

                if hinfo is not None:
                    sec_part = ts[13:19] if len(ts) >= 19 else ":00:00"
                    full_local = hinfo[5] + sec_part
                    if earliest_key is None or ts < earliest_key:
                        earliest_key = ts
                        earliest_str = full_local
                    if latest_key is None or ts > latest_key:
                        latest_key = ts
                        latest_str = full_local
                    by_month[hinfo[1]] += 1
                    by_day[hinfo[2]] += 1
                    by_hour[hinfo[3]] += 1
                    by_weekday[hinfo[4]] += 1
                elif ts:
                    if earliest_str is None or ts < earliest_str:
                        earliest_str = ts
                    if latest_str is None or ts > latest_str:
                        latest_str = ts

                msg_author = str(m.get("author") or self_name) if is_imp else self_name
                if include_imported:
                    author_msg_counts[msg_author] += 1
                    if msg_author not in author_is_self:
                        author_is_self[msg_author] = not is_imp

                content = m["content"]
                if content:
                    # 1. Extract URLs for link & domain stats
                    if "http://" in content or "https://" in content or "HTTP://" in content or "HTTPS://" in content:
                        found_urls = _EXTRACT_URL_RE.findall(content)
                        total_links += len(found_urls)
                        for raw_u in found_urls:
                            u = raw_u.rstrip(".,!?;:)")
                            dom = _extract_domain(u)
                            if dom:
                                domain_counter[dom] += 1

                    # 2. Extract Discord custom emojis before stripping Discord tags
                    if "<:" in content or "<a:" in content:
                        for anim, ename, eid in _CUSTOM_EMOJI_RE.findall(content):
                            ekey = f"custom:{eid}"
                            emoji_counts[ekey] += 1
                            if ekey not in emoji_meta:
                                emoji_meta[ekey] = {
                                    "key": ekey,
                                    "label": f":{ename}:",
                                    "name": ename,
                                    "is_custom": True,
                                    "id": eid,
                                    "animated": bool(anim),
                                }

                    # 3. Extract Unicode emojis (skip ASCII & Latin/Finnish-only strings in C)
                    if not content.isascii() and max(content) >= "\u231a":
                        for ue in _UNICODE_EMOJI_RE.findall(content):
                            ekey = f"unicode:{ue}"
                            emoji_counts[ekey] += 1
                            if ekey not in emoji_meta:
                                emoji_meta[ekey] = {
                                    "key": ekey,
                                    "label": ue,
                                    "name": ue,
                                    "is_custom": False,
                                    "id": "",
                                    "animated": False,
                                }

                    # 4. Clean URLs and Discord tags before counting words & phrases
                    cleaned = _URL_RE.sub(" ", content) if ("://" in content or "." in content) else content
                    if "<" in cleaned:
                        cleaned = _DISCORD_TAG_RE.sub(" ", cleaned)

                    lower_cleaned = cleaned.lower()
                    words = _WORD_RE.findall(lower_cleaned)
                    wcount = len(words)
                    total_words += wcount
                    if include_imported:
                        author_word_counts[msg_author] += wcount
                    for w in words:
                        if w not in stop_words and not w.isdigit() and not w.startswith("http"):
                            word_counter[w] += 1

                    # 5. Extract 2-word and 3-word phrases (skip single-word messages)
                    if " " in lower_cleaned:
                        for seg in _PHRASE_SPLIT_RE.split(lower_cleaned):
                            toks = [
                                t for t in _PHRASE_TOKEN_RE.findall(seg)
                                if (len(t) >= 2 or t in ("i", "a")) and not t.isdigit() and not t.startswith("http")
                            ]
                            n_toks = len(toks)
                            if n_toks < 2:
                                continue
                            for i in range(n_toks - 1):
                                t1, t2 = toks[i], toks[i + 1]
                                if t1 in custom_ignored or t2 in custom_ignored:
                                    continue
                                if t1 in _PHRASE_EDGE_STOP or t2 in _PHRASE_EDGE_STOP:
                                    continue
                                if t1 not in _BASE_STOP_WORDS or t2 not in _BASE_STOP_WORDS:
                                    ph2 = f"{t1} {t2}"
                                    if ph2 not in custom_ignored:
                                        bigram_counter[ph2] += 1
                                if i + 2 < n_toks:
                                    t3 = toks[i + 2]
                                    if t3 in custom_ignored or t3 in _PHRASE_EDGE_STOP:
                                        continue
                                    if (
                                        t1 not in _BASE_STOP_WORDS
                                        or t2 not in _BASE_STOP_WORDS
                                        or t3 not in _BASE_STOP_WORDS
                                    ):
                                        ph3 = f"{t1} {t2} {t3}"
                                        if ph3 not in custom_ignored:
                                            trigram_counter[ph3] += 1

        # Build diverse top phrases (preferring count >= 2, deduplicating redundant bigrams)
        min_ph = 2 if total_messages >= 10 else 1
        top_tri = [(p, c) for p, c in trigram_counter.most_common(40) if c >= min_ph]
        top_bi = [(p, c) for p, c in bigram_counter.most_common(60) if c >= min_ph]
        combined_phrases: list[tuple[str, int]] = sorted(
            top_tri + top_bi,
            key=lambda x: (x[1], len(x[0])),
            reverse=True,
        )
        kept_phrases: list[tuple[str, int]] = []
        for ph, cnt in combined_phrases:
            if len(kept_phrases) >= 25:
                break
            # Skip a 2-word sub-phrase if already covered by a kept 3-word phrase with similar frequency
            if ph.count(" ") == 1 and any(
                kp.count(" ") == 2 and ph in kp and cnt <= int(kc * 1.25)
                for kp, kc in kept_phrases
            ):
                continue
            kept_phrases.append((ph, cnt))

        top_emojis = [
            {**emoji_meta[k], "count": c}
            for k, c in emoji_counts.most_common(25)
            if k in emoji_meta
        ]

        # Busiest day & longest streak
        busiest_day: dict[str, Any] | None = None
        if by_day:
            b_date, b_cnt = by_day.most_common(1)[0]
            busiest_day = {"date": b_date, "count": b_cnt}
        longest_streak = _compute_longest_streak(set(by_day.keys()))

        # Activity heatmap window (full year if year selected, else last 365 days ending at latest day)
        heatmap: dict[str, Any] = {"start": None, "end": None, "days": []}
        if by_day:
            if year is not None:
                hm_start = date(year, 1, 1)
                hm_end = date(year, 12, 31)
            else:
                hm_end = date.fromisoformat(max(by_day.keys()))
                hm_start = hm_end - timedelta(days=364)
            s_iso = hm_start.isoformat()
            e_iso = hm_end.isoformat()
            hm_days = sorted((d, c) for d, c in by_day.items() if s_iso <= d <= e_iso)
            heatmap = {"start": s_iso, "end": e_iso, "days": hm_days}

        top_channels_list = []
        for cid_k, cnt in channel_counts.most_common(15):
            c = self.channels[cid_k]
            top_channels_list.append({
                "id": c["id"],
                "name": c["name"],
                "guild_name": c["guild_name"],
                "is_dm": c["is_dm"],
                "message_count": cnt,
            })

        top_servers_list = []
        for gid_k, cnt in server_counts.most_common(15):
            s = self.servers.get(gid_k)
            if not s:
                continue
            top_servers_list.append({
                "id": s["id"],
                "name": s["name"],
                "message_count": cnt,
                "channel_count": len(server_channels_active.get(gid_k, set())),
            })

        by_author_list = []
        if include_imported and author_msg_counts:
            for aname, acnt in author_msg_counts.most_common():
                by_author_list.append({
                    "author": aname,
                    "count": acnt,
                    "words": author_word_counts.get(aname, 0),
                    "pct": round((acnt / total_messages) * 100, 1) if total_messages else 0.0,
                    "is_self": author_is_self.get(aname, False),
                })

        result: dict[str, Any] = {
            "year": year,
            "tz_spec": tz,
            "available_years": sorted(available_years, reverse=True),
            "total_messages": total_messages,
            "total_channels": len(channel_counts) if year is not None else len(self.channels),
            "total_servers": len(server_counts) if year is not None else len(self.servers),
            "total_attachments": total_attachments,
            "total_links": total_links,
            "total_words": total_words,
            "dm_messages": dm_messages,
            "server_messages": server_messages,
            "earliest_message": earliest_str,
            "latest_message": latest_str,
            "busiest_day": busiest_day,
            "longest_streak": longest_streak,
            "by_month": sorted(by_month.items()),
            "by_hour": by_hour,
            "by_weekday": by_weekday,
            "heatmap": heatmap,
            "top_words": word_counter.most_common(30),
            "top_phrases": kept_phrases,
            "top_emojis": top_emojis,
            "top_domains": domain_counter.most_common(20),
            "top_channels": top_channels_list,
            "top_servers": top_servers_list,
        }
        if channel_id is not None:
            result["channel"] = self.channels[channel_id]
            result["by_author"] = by_author_list
            result["conversation_insights"] = self._compute_conversation_insights(
                self.messages_by_channel.get(channel_id, []),
                self_name=self_name,
                tz=tz,
                stop_words=stop_words,
                custom_ignored=custom_ignored,
            )
        if len(self._stats_cache) >= 64:
            self._stats_cache.pop(next(iter(self._stats_cache)))
        self._stats_cache[cache_key] = result
        return result

    def _compute_conversation_insights(
        self,
        msgs: list[dict[str, Any]],
        self_name: str,
        tz: str,
        stop_words: set[str],
        custom_ignored: set[str],
    ) -> dict[str, Any]:
        if not msgs:
            return {"has_two_way": False, "authors": [], "first_message": None, "longest_message": None}

        author_stats: dict[str, dict[str, Any]] = {}
        author_words: dict[str, Counter[str]] = defaultdict(Counter)
        author_phrases: dict[str, Counter[str]] = defaultdict(Counter)

        def _get_author(name: str, is_self: bool) -> dict[str, Any]:
            st = author_stats.get(name)
            if st is None:
                st = {
                    "author": name,
                    "is_self": is_self,
                    "count": 0,
                    "total_chars": 0,
                    "total_words": 0,
                    "questions": 0,
                    "shouting": 0,
                    "late_night": 0,
                    "starters": 0,
                    "reply_times": [],
                    "bursts": [],
                }
                author_stats[name] = st
            return st

        first_msg: dict[str, Any] | None = None
        longest_msg: dict[str, Any] | None = None

        prev_author: str | None = None
        prev_dt: datetime | None = None
        cur_burst_author: str | None = None
        cur_burst_len = 0
        total_conversations = 0

        for m in msgs:
            is_imp = bool(m.get("imported"))
            author = str(m.get("author") or self_name) if is_imp else self_name
            ast = _get_author(author, not is_imp)
            ast["count"] += 1

            content = m["content"] or ""
            ts = m["timestamp"]
            raw_dt = _parse_timestamp(ts) if ts else None
            local_dt = convert_dt_tz(raw_dt, tz) if raw_dt is not None else None
            ts_local = local_dt.strftime("%Y-%m-%d %H:%M:%S") if local_dt is not None else ts

            if first_msg is None:
                first_msg = {
                    "id": m["id"],
                    "timestamp_local": ts_local,
                    "author": author,
                    "content": content[:180] if content else ("(attachment)" if m["attachments"] else "(empty)"),
                }

            if content:
                clen = len(content)
                ast["total_chars"] += clen
                if longest_msg is None or clen > longest_msg["length"]:
                    longest_msg = {
                        "id": m["id"],
                        "timestamp_local": ts_local,
                        "author": author,
                        "length": clen,
                        "snippet": content[:200],
                    }
                if "?" in content:
                    ast["questions"] += 1
                letters = [ch for ch in content if ch.isalpha()]
                if len(letters) >= 4:
                    upper_cnt = sum(1 for ch in letters if ch.isupper())
                    if upper_cnt / len(letters) >= 0.7:
                        ast["shouting"] += 1

                cleaned = _URL_RE.sub(" ", content) if ("://" in content or "." in content) else content
                if "<" in cleaned:
                    cleaned = _DISCORD_TAG_RE.sub(" ", cleaned)
                low = cleaned.lower()
                words = _WORD_RE.findall(low)
                ast["total_words"] += len(words)
                wc = author_words[author]
                for w in words:
                    if w not in stop_words and not w.isdigit() and not w.startswith("http"):
                        wc[w] += 1
                pc = author_phrases[author]
                for seg in _PHRASE_SPLIT_RE.split(low):
                    toks = [
                        t for t in _PHRASE_TOKEN_RE.findall(seg)
                        if (len(t) >= 2 or t in ("i", "a")) and not t.isdigit() and not t.startswith("http")
                    ]
                    for i in range(len(toks) - 1):
                        t1, t2 = toks[i], toks[i + 1]
                        if t1 in custom_ignored or t2 in custom_ignored:
                            continue
                        if t1 in _PHRASE_EDGE_STOP or t2 in _PHRASE_EDGE_STOP:
                            continue
                        if t1 not in _BASE_STOP_WORDS or t2 not in _BASE_STOP_WORDS:
                            ph = f"{t1} {t2}"
                            if ph not in custom_ignored:
                                pc[ph] += 1

            if local_dt is not None and 0 <= local_dt.hour < 5:
                ast["late_night"] += 1

            # Conversation starter (first message or >= 4h silence) & reply time (<= 24h)
            if raw_dt is not None:
                if prev_dt is None:
                    ast["starters"] += 1
                    total_conversations += 1
                else:
                    gap = (raw_dt - prev_dt).total_seconds()
                    if gap >= 14400:  # 4 hours
                        ast["starters"] += 1
                        total_conversations += 1
                    elif prev_author is not None and author != prev_author and 0 <= gap <= 86400:
                        ast["reply_times"].append(gap)
                prev_dt = raw_dt

            # Consecutive burst / double-text tracking
            if author == cur_burst_author:
                cur_burst_len += 1
            else:
                if cur_burst_author is not None:
                    author_stats[cur_burst_author]["bursts"].append(cur_burst_len)
                cur_burst_author = author
                cur_burst_len = 1

            prev_author = author

        if cur_burst_author is not None:
            author_stats[cur_burst_author]["bursts"].append(cur_burst_len)

        authors_out = []
        for ast in sorted(author_stats.values(), key=lambda x: x["count"], reverse=True):
            cnt = ast["count"]
            rtimes = sorted(ast["reply_times"])
            n_r = len(rtimes)
            med_reply = round(rtimes[n_r // 2], 1) if n_r else None
            avg_reply = round(sum(rtimes) / n_r, 1) if n_r else None
            bursts = ast["bursts"]
            n_b = len(bursts)
            avg_burst = round(sum(bursts) / n_b, 2) if n_b else 1.0
            max_burst = max(bursts) if bursts else 1
            double_pct = round(sum(1 for b in bursts if b >= 2) / n_b * 100, 1) if n_b else 0.0
            aname = ast["author"]
            authors_out.append({
                "author": aname,
                "is_self": ast["is_self"],
                "count": cnt,
                "avg_chars": round(ast["total_chars"] / cnt, 1) if cnt else 0.0,
                "avg_words": round(ast["total_words"] / cnt, 1) if cnt else 0.0,
                "questions": ast["questions"],
                "question_pct": round(ast["questions"] / cnt * 100, 1) if cnt else 0.0,
                "shouting": ast["shouting"],
                "late_night_pct": round(ast["late_night"] / cnt * 100, 1) if cnt else 0.0,
                "conversations_started": ast["starters"],
                "conversations_started_pct": round(ast["starters"] / total_conversations * 100, 1) if total_conversations else 0.0,
                "median_reply_sec": med_reply,
                "avg_reply_sec": avg_reply,
                "reply_samples": n_r,
                "avg_burst": avg_burst,
                "max_burst": max_burst,
                "double_text_pct": double_pct,
                "top_words": author_words[aname].most_common(12),
                "top_phrases": [p for p in author_phrases[aname].most_common(10) if p[1] >= 2] or author_phrases[aname].most_common(6),
            })

        return {
            "has_two_way": len(authors_out) >= 2,
            "total_conversations": total_conversations,
            "first_message": first_msg,
            "longest_message": longest_msg,
            "authors": authors_out,
        }

    # --- Query methods for the API ---

    def get_summary(self, year: int | None = None) -> dict[str, Any]:
        stats = self.stats if year is None else self.compute_stats(year=year)
        return {
            "source_path": self.source_path,
            "merged_sources": [self.source_path, *self.extra_sources],
            "package_key": self.get_package_key(),
            "is_zip": self.is_zip,
            "sections": self.sections,
            "file_count": len(self.source.files),
            "has_avatar": self.avatar_relpath is not None,
            "user": {
                "id": self.account.get("id"),
                "username": self.account.get("username"),
                "global_name": self.account.get("global_name"),
                "discriminator": self.account.get("discriminator"),
                "email": self.account.get("email"),
            },
            "mention_users": self.user_directory,
            "mention_channels": {cid: c["name"] for cid, c in self.channels.items()},
            "stats": stats,
            "counts": {
                "channels": len(self.channels),
                "servers": len(self.servers),
                "ads_files": len(self.ads),
                "activities_files": len(self.activities),
                "activity_files": len(self.activity_files),
                "support_tickets": len(self.support_tickets),
            },
            "readme": self.readme_text,
        }

    def list_channels(self, kind: str = "all", query: str = "", guild_id: str = "") -> list[dict[str, Any]]:
        q = query.strip().lower()
        result = []
        for c in self.channels.values():
            if kind == "dm" and not c["is_dm"]:
                continue
            if kind == "server" and c["is_dm"]:
                continue
            if guild_id and c["guild_id"] != guild_id:
                continue
            if q:
                hay = f"{c['name']} {c['guild_name']} {c['id']} {' '.join(c['recipient_names'])}".lower()
                if q not in hay:
                    continue
            result.append(c)
        result.sort(key=lambda c: (c["message_count"], c["last_timestamp"]), reverse=True)
        return result

    def get_channel_messages(
        self,
        channel_id: str,
        offset: int = 0,
        limit: int = 100,
        query: str = "",
        has_attachments: bool = False,
        date_from: str = "",
        date_to: str = "",
        order: str = "desc",
        around_id: str = "",
        tz_spec: str | None = None,
    ) -> dict[str, Any]:
        channel = self.channels.get(channel_id)
        if not channel:
            return {"error": "Channel not found", "messages": [], "total": 0}

        tz = tz_spec if tz_spec is not None else self.tz_spec
        msgs = self.messages_by_channel.get(channel_id, [])
        q = query.strip().lower()

        filtered = msgs
        if q or has_attachments or date_from or date_to:
            filtered = []
            for m in msgs:
                if has_attachments and not m["attachments"]:
                    continue
                if date_from and m["timestamp"][:10] < date_from:
                    continue
                if date_to and m["timestamp"][:10] > date_to:
                    continue
                if q and q not in m["content"].lower() and not any(q in a.lower() for a in m["attachments"]):
                    continue
                filtered.append(m)

        if order == "desc":
            filtered = list(reversed(filtered))

        total = len(filtered)
        target_id = ""
        if around_id:
            for idx, m in enumerate(filtered):
                if m.get("id") == around_id:
                    offset = max(0, idx - limit // 2)
                    target_id = around_id
                    break

        page_raw = filtered[offset : offset + limit]
        page = [
            {**m, "timestamp_local": format_timestamp_tz(m["timestamp"], tz)}
            for m in page_raw
        ]
        return {
            "channel": channel,
            "total": total,
            "offset": offset,
            "limit": limit,
            "target_id": target_id,
            "messages": page,
        }

    def get_imported_messages(self, channel_id: str) -> list[dict[str, Any]]:
        return [m for m in self.messages_by_channel.get(channel_id, []) if m.get("imported")]

    def apply_persisted_merges(self, merges_by_channel: dict[str, list[dict[str, Any]]]) -> int:
        total_restored = 0
        for cid, saved_msgs in merges_by_channel.items():
            channel = self.channels.get(cid)
            if not channel or not saved_msgs:
                continue
            existing = self.messages_by_channel.get(cid, [])
            existing_ids = {m["id"] for m in existing if m.get("id")}
            existing_sigs = {
                (m["timestamp"], m["content"], m.get("author", ""))
                for m in existing
            }
            restored = 0
            for raw_m in saved_msgs:
                if not isinstance(raw_m, dict):
                    continue
                m = {
                    "id": str(raw_m.get("id") or ""),
                    "timestamp": str(raw_m.get("timestamp") or ""),
                    "content": str(raw_m.get("content") or ""),
                    "attachments": _normalize_attachments(raw_m.get("attachments")),
                    "author": str(raw_m.get("author") or "Friend"),
                    "imported": True,
                }
                if m["id"] and m["id"] in existing_ids:
                    continue
                sig = (m["timestamp"], m["content"], m["author"])
                if not m["id"] and sig in existing_sigs:
                    continue
                existing.append(m)
                if m["id"]:
                    existing_ids.add(m["id"])
                existing_sigs.add(sig)
                restored += 1

            if restored:
                existing.sort(key=lambda x: x["timestamp"])
                self.messages_by_channel[cid] = existing
                channel["message_count"] = len(existing)
                channel["imported_count"] = sum(1 for x in existing if x.get("imported"))
                channel["attachment_count"] = sum(len(x["attachments"]) for x in existing)
                channel["first_timestamp"] = existing[0]["timestamp"]
                channel["last_timestamp"] = existing[-1]["timestamp"]
                total_restored += restored
        if total_restored:
            self._invalidate_caches()
        return total_restored

    def clear_imported_messages(self, channel_id: str) -> dict[str, Any]:
        channel = self.channels.get(channel_id)
        if not channel:
            return {"error": "Channel not found"}
        existing = self.messages_by_channel.get(channel_id, [])
        kept = [m for m in existing if not m.get("imported")]
        removed = len(existing) - len(kept)
        self.messages_by_channel[channel_id] = kept
        channel["message_count"] = len(kept)
        channel["imported_count"] = 0
        channel["attachment_count"] = sum(len(m["attachments"]) for m in kept)
        channel["first_timestamp"] = kept[0]["timestamp"] if kept else ""
        channel["last_timestamp"] = kept[-1]["timestamp"] if kept else ""
        if removed:
            self._invalidate_caches()
        return {
            "ok": True,
            "removed": removed,
            "total": len(kept),
        }

    def import_channel_messages(
        self,
        channel_id: str,
        raw_text: str,
        filename: str = "",
        author_name: str = "",
    ) -> dict[str, Any]:
        """Merge an exported DM JSON or raw Discord messages.json/messages.csv into a channel."""
        channel = self.channels.get(channel_id)
        if not channel:
            return {"error": "Channel not found"}

        default_author = (
            author_name.strip()
            or (channel["recipient_names"][0] if channel.get("recipient_names") else "")
            or _clean_dm_name(channel["name"])
            or "Friend"
        )

        parsed_msgs: list[dict[str, Any]] = []
        resolved_author = default_author

        stripped = raw_text.lstrip()
        is_json = filename.lower().endswith(".json") or stripped.startswith(("{", "["))

        if is_json:
            data = _safe_json_loads(raw_text)
            if data is None:
                return {"error": "Invalid JSON file"}
            if isinstance(data, dict):
                auth_obj = data.get("author")
                if isinstance(auth_obj, dict):
                    resolved_author = (
                        author_name.strip()
                        or auth_obj.get("global_name")
                        or auth_obj.get("username")
                        or default_author
                    )
                raw_list = data.get("messages")
                if not isinstance(raw_list, list):
                    return {"error": "JSON object does not contain a 'messages' list"}
            elif isinstance(data, list):
                raw_list = data
            else:
                return {"error": "Unsupported JSON structure"}

            for m in raw_list:
                if not isinstance(m, dict):
                    continue
                ts = str(m.get("timestamp") or m.get("Timestamp") or "")
                content = str(
                    m.get("content")
                    if m.get("content") is not None
                    else (m.get("Contents") if m.get("Contents") is not None else (m.get("contents") or ""))
                )
                attachments = _normalize_attachments(
                    m.get("attachments") if m.get("attachments") is not None else m.get("Attachments")
                )
                msg_author = str(m.get("author") or resolved_author)
                parsed_msgs.append({
                    "id": str(m.get("id") or m.get("ID") or ""),
                    "timestamp": ts,
                    "content": content,
                    "attachments": attachments,
                    "author": msg_author,
                    "imported": True,
                })
        else:
            # CSV fallback (legacy messages.csv)
            reader = csv.DictReader(io.StringIO(raw_text))
            for row in reader:
                ts = str(row.get("Timestamp") or row.get("timestamp") or "")
                content = str(row.get("Contents") or row.get("contents") or "")
                attachments = _normalize_attachments(row.get("Attachments") or row.get("attachments"))
                if not ts and not content and not attachments:
                    continue
                parsed_msgs.append({
                    "id": str(row.get("ID") or row.get("id") or ""),
                    "timestamp": ts,
                    "content": content,
                    "attachments": attachments,
                    "author": resolved_author,
                    "imported": True,
                })

        if not parsed_msgs:
            return {"error": "No messages found in imported file"}

        existing = self.messages_by_channel.get(channel_id, [])
        existing_ids = {m["id"] for m in existing if m.get("id")}
        existing_sigs = {
            (m["timestamp"], m["content"], m.get("author", ""))
            for m in existing
        }

        added = 0
        for m in parsed_msgs:
            if m["id"] and m["id"] in existing_ids:
                continue
            sig = (m["timestamp"], m["content"], m.get("author", ""))
            if not m["id"] and sig in existing_sigs:
                continue
            existing.append(m)
            if m["id"]:
                existing_ids.add(m["id"])
            existing_sigs.add(sig)
            added += 1

        existing.sort(key=lambda x: x["timestamp"])
        self.messages_by_channel[channel_id] = existing

        channel["message_count"] = len(existing)
        channel["imported_count"] = sum(1 for x in existing if x.get("imported"))
        channel["attachment_count"] = sum(len(m["attachments"]) for m in existing)
        if existing:
            channel["first_timestamp"] = existing[0]["timestamp"]
            channel["last_timestamp"] = existing[-1]["timestamp"]
        if added:
            self._invalidate_caches()

        return {
            "ok": True,
            "added": added,
            "skipped": len(parsed_msgs) - added,
            "author": resolved_author,
            "total": len(existing),
            "imported_count": channel["imported_count"],
        }

    def _ensure_search_index(self) -> list[tuple[Any, ...]]:
        """Build a pre-sorted global message index once lazily for fast search & pagination."""
        if self._search_index is not None:
            return self._search_index
        idx: list[tuple[Any, ...]] = []
        for cid, msgs in self.messages_by_channel.items():
            ch = self.channels[cid]
            gid = ch["guild_id"]
            is_dm = ch["is_dm"]
            for m in msgs:
                ts = m["timestamp"]
                atts = m["attachments"]
                att_low = "\n".join(atts).lower() if atts else ""
                idx.append((
                    ts,
                    ts[:10],
                    cid,
                    gid,
                    is_dm,
                    bool(atts),
                    m["content"].lower() if m["content"] else "",
                    att_low,
                    m,
                ))
        idx.sort(key=lambda row: row[0], reverse=True)
        self._search_index = idx
        return idx

    def search_messages(
        self,
        query: str = "",
        channel_id: str = "",
        guild_id: str = "",
        kind: str = "all",
        has_attachments: bool = False,
        date_from: str = "",
        date_to: str = "",
        offset: int = 0,
        limit: int = 50,
        tz_spec: str | None = None,
    ) -> dict[str, Any]:
        tz = tz_spec if tz_spec is not None else self.tz_spec
        q = query.strip().lower()
        idx = self._ensure_search_index()

        total = 0
        page_rows: list[tuple[str, dict[str, Any]]] = []
        end_idx = offset + limit

        for _, ts_date, cid, gid, is_dm, has_att, c_low, a_low, m in idx:
            if channel_id and cid != channel_id:
                continue
            if guild_id and gid != guild_id:
                continue
            if kind == "dm" and not is_dm:
                continue
            if kind == "server" and is_dm:
                continue
            if has_attachments and not has_att:
                continue
            if date_from and ts_date < date_from:
                continue
            if date_to and ts_date > date_to:
                continue
            if q and q not in c_low and (not a_low or q not in a_low):
                continue
            if offset <= total < end_idx:
                page_rows.append((cid, m))
            total += 1

        page = []
        for cid, m in page_rows:
            ch = self.channels[cid]
            page.append({
                **m,
                "channel_id": cid,
                "channel_name": ch["name"],
                "guild_name": ch["guild_name"],
                "is_dm": ch["is_dm"],
                "timestamp_local": format_timestamp_tz(m["timestamp"], tz),
            })
        return {
            "total": total,
            "offset": offset,
            "limit": limit,
            "results": page,
        }

    def _ensure_media_index(self) -> tuple[list[tuple[str, str, dict[str, Any]]], dict[str, list[tuple[str, str, dict[str, Any]]]]]:
        """Build a pre-classified, newest-first Media & Links index once lazily."""
        if self._media_index is not None and self._media_by_channel is not None:
            return self._media_index, self._media_by_channel

        self_name = (
            self.account.get("global_name")
            or self.account.get("username")
            or "You"
        )
        all_rows: list[tuple[str, str, dict[str, Any]]] = []
        by_chan: dict[str, list[tuple[str, str, dict[str, Any]]]] = defaultdict(list)

        for cid, msgs in self.messages_by_channel.items():
            ch = self.channels[cid]
            cname = ch["name"]
            gname = ch["guild_name"]
            is_dm = ch["is_dm"]
            ch_hay = f"{cname} {gname}".lower()

            for m in msgs:
                atts = m["attachments"]
                content = m["content"]
                has_http = bool(
                    content and ("http://" in content or "https://" in content or "HTTP://" in content or "HTTPS://" in content)
                )
                if not atts and not has_http:
                    continue

                seen_urls: set[str] = set()
                extracted: list[tuple[str, bool]] = []
                for att in atts:
                    if att and att not in seen_urls:
                        seen_urls.add(att)
                        extracted.append((att, True))
                if has_http:
                    for raw_u in _EXTRACT_URL_RE.findall(content):
                        u = raw_u.rstrip(".,!?;:)")
                        if u and u not in seen_urls:
                            seen_urls.add(u)
                            extracted.append((u, False))
                if not extracted:
                    continue

                ts = m["timestamp"]
                ts_date = ts[:10]
                author = str(m.get("author") or self_name)
                snippet = content[:140] if content else ""
                snip_low = snippet.lower()
                mid = m["id"]

                for url, is_att in extracted:
                    mtype, needs_unfurl, filename, domain = _classify_url(url, is_attachment=is_att)
                    item = {
                        "url": url,
                        "media_type": mtype,
                        "needs_unfurl": needs_unfurl,
                        "filename": filename,
                        "domain": domain,
                        "message_id": mid,
                        "timestamp": ts,
                        "author": author,
                        "content_snippet": snippet,
                        "channel_id": cid,
                        "channel_name": cname,
                        "guild_name": gname,
                        "is_dm": is_dm,
                    }
                    hay_low = f"{url} {filename} {domain} {snip_low} {ch_hay}".lower()
                    row = (ts_date, hay_low, item)
                    all_rows.append(row)
                    by_chan[cid].append(row)

        all_rows.sort(key=lambda r: r[2]["timestamp"], reverse=True)
        for rows in by_chan.values():
            rows.sort(key=lambda r: r[2]["timestamp"], reverse=True)

        self._media_index = all_rows
        self._media_by_channel = by_chan
        return all_rows, by_chan

    def get_media_items(
        self,
        channel_id: str = "",
        media_type: str = "all",
        kind: str = "all",
        query: str = "",
        date_from: str = "",
        date_to: str = "",
        offset: int = 0,
        limit: int = 60,
        tz_spec: str | None = None,
    ) -> dict[str, Any]:
        tz = tz_spec if tz_spec is not None else self.tz_spec
        q = query.strip().lower()
        mtype_filter = (media_type or "all").strip().lower()

        if channel_id and channel_id not in self.channels:
            return {"error": "Channel not found", "total": 0, "items": [], "counts": {}}

        all_rows, by_chan = self._ensure_media_index()
        rows = by_chan.get(channel_id, []) if channel_id else all_rows

        counts: Counter[str] = Counter()
        total = 0
        page_items: list[dict[str, Any]] = []
        end_idx = offset + limit

        for ts_date, hay_low, item in rows:
            if not channel_id:
                if kind == "dm" and not item["is_dm"]:
                    continue
                if kind == "server" and item["is_dm"]:
                    continue
            if date_from and ts_date < date_from:
                continue
            if date_to and ts_date > date_to:
                continue
            if q and q not in hay_low:
                continue
            mtype = item["media_type"]
            counts["all"] += 1
            counts[mtype] += 1
            if mtype_filter != "all" and mtype != mtype_filter:
                continue
            if offset <= total < end_idx:
                page_items.append(item)
            total += 1

        page = [
            {**item, "timestamp_local": format_timestamp_tz(item["timestamp"], tz)}
            for item in page_items
        ]
        return {
            "total": total,
            "offset": offset,
            "limit": limit,
            "counts": {
                "all": counts.get("all", 0),
                "image": counts.get("image", 0),
                "gif": counts.get("gif", 0),
                "video": counts.get("video", 0),
                "audio": counts.get("audio", 0),
                "link": counts.get("link", 0),
                "file": counts.get("file", 0),
            },
            "items": page,
        }

    def get_server_detail(self, server_id: str) -> dict[str, Any]:
        srv = self.servers.get(server_id)
        if not srv:
            return {"error": "Server not found"}

        detail: dict[str, Any] = dict(srv)
        detail["channels"] = self.list_channels(guild_id=server_id)
        detail["audit_log"] = []
        for f in srv["files"]:
            if f.lower().endswith("audit-log.json"):
                parsed = _safe_json_loads(self.source.read_text(f))
                if isinstance(parsed, list):
                    detail["audit_log"] = parsed[:200]
                elif isinstance(parsed, dict):
                    detail["audit_log"] = parsed
        return detail

    def merge_package(self, other_path: str | Path) -> dict[str, Any]:
        """Merge another Discord Data Package (.zip or folder) into this loaded package."""
        resolved = str(Path(other_path).resolve())
        existing_sources = {self.source_path.lower(), *(p.lower() for p in self.extra_sources)}
        if resolved.lower() in existing_sources:
            return {"error": "This package is already loaded or merged."}

        other = DiscordPackage(other_path, tz_spec=self.tz_spec, ignored_words=self.ignored_words)
        added_messages = 0
        skipped_messages = 0
        added_channels = 0
        added_servers = 0

        try:
            # 1. Merge user directory
            for uid, uname in other.user_directory.items():
                if uid and uname and uid not in self.user_directory:
                    self.user_directory[uid] = uname

            # 2. Merge servers
            for sid, srv in other.servers.items():
                if sid not in self.servers:
                    self.servers[sid] = {
                        **srv,
                        "files": [],  # Avoid dangling references after other.close()
                        "message_count": 0,
                        "channel_count": 0,
                    }
                    added_servers += 1

            # 3. Merge channels & messages (deduplicated)
            for cid, other_ch in other.channels.items():
                other_msgs = other.messages_by_channel.get(cid, [])
                if cid not in self.channels:
                    self.channels[cid] = dict(other_ch)
                    self.messages_by_channel[cid] = [dict(m) for m in other_msgs]
                    added_channels += 1
                    added_messages += len(other_msgs)
                else:
                    ch = self.channels[cid]
                    existing = self.messages_by_channel.get(cid, [])
                    existing_ids = {m["id"] for m in existing if m.get("id")}
                    existing_sigs = {
                        (m["timestamp"], m["content"], m.get("author", ""))
                        for m in existing
                    }
                    ch_added = 0
                    for m in other_msgs:
                        mid = m.get("id") or ""
                        if mid and mid in existing_ids:
                            skipped_messages += 1
                            continue
                        sig = (m["timestamp"], m["content"], m.get("author", ""))
                        if not mid and sig in existing_sigs:
                            skipped_messages += 1
                            continue
                        existing.append(dict(m))
                        if mid:
                            existing_ids.add(mid)
                        existing_sigs.add(sig)
                        ch_added += 1
                        added_messages += 1

                    if ch_added:
                        existing.sort(key=lambda x: x["timestamp"])
                        self.messages_by_channel[cid] = existing
                        ch["message_count"] = len(existing)
                        ch["imported_count"] = sum(1 for x in existing if x.get("imported"))
                        ch["attachment_count"] = sum(len(x["attachments"]) for x in existing)
                        ch["first_timestamp"] = existing[0]["timestamp"]
                        ch["last_timestamp"] = existing[-1]["timestamp"]
                    if ch["name"].startswith("Channel ") and not other_ch["name"].startswith("Channel "):
                        ch["name"] = other_ch["name"]

            # 4. Recompute server message/channel counts cleanly
            for srv in self.servers.values():
                srv["message_count"] = 0
                srv["channel_count"] = 0
            for ch in self.channels.values():
                gid = ch.get("guild_id")
                if gid and gid in self.servers:
                    self.servers[gid]["message_count"] += ch["message_count"]
                    self.servers[gid]["channel_count"] += 1

            # 5. Merge support tickets (deduplicate by id)
            existing_tids = {str(t.get("id")) for t in self.support_tickets if isinstance(t, dict) and t.get("id")}
            for t in other.support_tickets:
                tid = str(t.get("id")) if isinstance(t, dict) and t.get("id") else ""
                if tid and tid in existing_tids:
                    continue
                self.support_tickets.append(t)
                if tid:
                    existing_tids.add(tid)

            self.extra_sources.append(other.source_path)
            self._invalidate_caches()
            self._compute_stats()
        finally:
            other.close()

        return {
            "ok": True,
            "source_path": resolved,
            "added_messages": added_messages,
            "skipped_messages": skipped_messages,
            "added_channels": added_channels,
            "added_servers": added_servers,
            "merged_sources": [self.source_path, *self.extra_sources],
            "summary": self.get_summary(),
        }

    def get_activity_signature(self) -> str:
        raw = "|".join(f"{f['path']}:{f['size']}" for f in sorted(self.activity_files, key=lambda x: x["path"]))
        return hashlib.sha256(raw.encode("utf-8", errors="ignore")).hexdigest()[:20]

    def compute_activity_insights(
        self,
        max_lines_per_file: int = 350_000,
        tz_spec: str | None = None,
    ) -> dict[str, Any]:
        """Stream Activity NDJSON logs into visual insights (uses native C if compiled, else fast byte scanner)."""
        from telemetry_accel import compute_activity_insights_fast

        tz = tz_spec if tz_spec is not None else self.tz_spec
        cache_key = (tz, max_lines_per_file)
        if cache_key in self._activity_insights_cache:
            return self._activity_insights_cache[cache_key]

        insights = compute_activity_insights_fast(
            self.source,
            self.activity_files,
            tz_spec=tz,
            max_lines_per_file=max_lines_per_file,
        )
        self._activity_insights_cache[cache_key] = insights
        return insights

    def read_activity_events(
        self, relpath: str, offset: int = 0, limit: int = 50, event_filter: str = ""
    ) -> dict[str, Any]:
        if not self.source.exists(relpath):
            return {"error": "File not found"}

        filt = event_filter.strip().lower()
        events: list[Any] = []
        event_types: Counter[str] = Counter()
        total_matched = 0
        total_lines = 0
        max_scan = 200_000  # Safety cap for massive analytics files

        for line in self.source.open_text_lines(relpath):
            line = line.strip()
            if not line:
                continue
            total_lines += 1
            if total_lines > max_scan:
                break
            obj = _safe_json_loads(line)
            if isinstance(obj, dict):
                etype = str(obj.get("event_type") or obj.get("type") or "event")
                event_types[etype] += 1
                if filt and filt not in line.lower():
                    continue
                if total_matched >= offset and len(events) < limit:
                    events.append(obj)
                total_matched += 1
            elif total_lines == 1:
                # Might be a standard JSON file rather than NDJSON
                full = _safe_json_loads(self.source.read_text(relpath, max_bytes=2_000_000))
                return {
                    "path": relpath,
                    "format": "json",
                    "data": full,
                    "truncated": self.source.file_size(relpath) > 2_000_000,
                }

        return {
            "path": relpath,
            "format": "ndjson",
            "total_lines_scanned": total_lines,
            "truncated_scan": total_lines > max_scan,
            "total_matched": total_matched,
            "offset": offset,
            "limit": limit,
            "top_event_types": event_types.most_common(25),
            "events": events,
        }

    def list_raw_files(self, prefix: str = "") -> list[dict[str, Any]]:
        out = []
        for f in self.source.files:
            if prefix and not f.startswith(prefix):
                continue
            out.append({
                "path": f,
                "size": self.source.file_size(f),
            })
        return out

    def read_raw_file(self, relpath: str, max_bytes: int = 500_000) -> dict[str, Any]:
        if not self.source.exists(relpath):
            return {"error": "File not found"}
        size = self.source.file_size(relpath)
        mime, _ = mimetypes.guess_type(relpath)
        if mime and mime.startswith("image/"):
            return {"path": relpath, "size": size, "mime": mime, "is_image": True}
        text = self.source.read_text(relpath, max_bytes=max_bytes)
        return {
            "path": relpath,
            "size": size,
            "truncated": size > max_bytes,
            "mime": mime or "text/plain",
            "is_image": False,
            "content": text,
        }


def find_default_packages() -> list[str]:
    """Look for Discord package.zip or extracted folders in Downloads and CWD."""
    candidates: list[Path] = []
    home = Path.home()
    search_dirs = [
        home / "Downloads",
        Path.cwd(),
    ]
    for d in search_dirs:
        try:
            if not d.exists():
                continue
            entries = list(d.iterdir())
        except OSError:
            continue
        for item in entries:
            try:
                name = item.name.lower()
                if item.is_file() and name.endswith(".zip") and ("package" in name or "discord" in name):
                    candidates.append(item)
                elif item.is_dir() and ("package" in name or "discord" in name):
                    sub_names = {p.name.lower() for p in item.iterdir() if p.is_dir()}
                    if sub_names & set(FOLDER_ALIASES.keys()):
                        candidates.append(item)
            except OSError:
                continue
    return [str(p.resolve()) for p in candidates[:10]]
