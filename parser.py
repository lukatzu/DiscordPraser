"""
Discord Data Package Parser
Supports both .zip archives and extracted directories.
Handles localized folder names (Finnish, English, and content-based fallback),
modern messages.json and legacy messages.csv, and streaming NDJSON activity logs.
"""

from __future__ import annotations

import csv
import io
import json
import mimetypes
import os
import re
import zipfile
from collections import Counter, defaultdict
from datetime import datetime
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


def _safe_json_loads(text: str) -> Any:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def _parse_timestamp(ts: str) -> datetime | None:
    if not ts:
        return None
    ts_clean = ts.strip()
    # Common Discord formats:
    # "2024-05-12 14:23:01" or "2024-05-12T14:23:01.123000+00:00" or "2024-05-12 14:23:01.123000+00:00"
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
    try:
        return datetime.fromisoformat(ts_clean.replace("Z", "+00:00")).replace(tzinfo=None)
    except ValueError:
        return None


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

    def __init__(self, path: str | Path):
        self.source = PackageSource(path)
        self.source_path = str(self.source.path)
        self.is_zip = self.source.is_zip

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

        self._parse_all()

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
            if not name:
                if recipient_names:
                    name = ", ".join(recipient_names)
                else:
                    name = f"Channel {cid}"
            elif name.startswith("Direct Message with ") and recipient_names:
                # Keep Discord's index name if it has the username
                pass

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
        total_messages = 0
        total_attachments = 0
        total_words = 0
        dm_messages = 0
        server_messages = 0
        by_month: Counter[str] = Counter()
        by_hour: Counter[int] = Counter()
        by_weekday: Counter[int] = Counter()
        word_counter: Counter[str] = Counter()

        earliest: str | None = None
        latest: str | None = None

        stop_words = {
            "the", "and", "for", "that", "this", "with", "you", "have", "not", "are",
            "but", "was", "just", "like", "what", "from", "your", "they", "can", "all",
            "että", "kun", "oli", "ole", "mutta", "niin", "vain", "tai", "jos", "sen",
            "hän", "olla", "ovat", "nyt", "voi", "mitä", "sitä", "tää", "oon", "ei",
            "ja", "on", "se", "en", "et", "mä", "sä", "se", "ku", "et", "to", "of", "in",
            "is", "it", "be", "at", "so", "we", "me", "my", "no", "ok", "http", "https",
        }

        for cid, msgs in self.messages_by_channel.items():
            ch = self.channels[cid]
            count = len(msgs)
            total_messages += count
            if ch["is_dm"]:
                dm_messages += count
            else:
                server_messages += count

            for m in msgs:
                total_attachments += len(m["attachments"])
                ts = m["timestamp"]
                if ts:
                    if earliest is None or ts < earliest:
                        earliest = ts
                    if latest is None or ts > latest:
                        latest = ts
                    dt = _parse_timestamp(ts)
                    if dt:
                        by_month[dt.strftime("%Y-%m")] += 1
                        by_hour[dt.hour] += 1
                        by_weekday[dt.weekday()] += 1

                content = m["content"]
                if content:
                    words = re.findall(r"[a-zA-ZäöåÄÖÅ0-9']{3,}", content.lower())
                    total_words += len(words)
                    for w in words:
                        if w not in stop_words and not w.isdigit() and not w.startswith("http"):
                            word_counter[w] += 1

        top_channels = sorted(
            self.channels.values(),
            key=lambda c: c["message_count"],
            reverse=True,
        )[:15]

        top_servers = sorted(
            [s for s in self.servers.values() if s["message_count"] > 0],
            key=lambda s: s["message_count"],
            reverse=True,
        )[:15]

        self.stats = {
            "total_messages": total_messages,
            "total_channels": len(self.channels),
            "total_servers": len(self.servers),
            "total_attachments": total_attachments,
            "total_words": total_words,
            "dm_messages": dm_messages,
            "server_messages": server_messages,
            "earliest_message": earliest,
            "latest_message": latest,
            "by_month": sorted(by_month.items()),
            "by_hour": [by_hour.get(h, 0) for h in range(24)],
            "by_weekday": [by_weekday.get(d, 0) for d in range(7)],
            "top_words": word_counter.most_common(30),
            "top_channels": [
                {
                    "id": c["id"],
                    "name": c["name"],
                    "guild_name": c["guild_name"],
                    "is_dm": c["is_dm"],
                    "message_count": c["message_count"],
                }
                for c in top_channels
            ],
            "top_servers": [
                {
                    "id": s["id"],
                    "name": s["name"],
                    "message_count": s["message_count"],
                    "channel_count": s["channel_count"],
                }
                for s in top_servers
            ],
        }

    # --- Query methods for the API ---

    def get_summary(self) -> dict[str, Any]:
        return {
            "source_path": self.source_path,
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
            "stats": self.stats,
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
    ) -> dict[str, Any]:
        channel = self.channels.get(channel_id)
        if not channel:
            return {"error": "Channel not found", "messages": [], "total": 0}

        msgs = self.messages_by_channel.get(channel_id, [])
        q = query.strip().lower()

        filtered = msgs
        if q or has_attachments or date_from or date_to:
            filtered = []
            for m in msgs:
                if has_attachments and not m["attachments"]:
                    continue
                if date_from and m["timestamp"] < date_from:
                    continue
                if date_to and m["timestamp"] > (date_to + " 23:59:59"):
                    continue
                if q and q not in m["content"].lower() and not any(q in a.lower() for a in m["attachments"]):
                    continue
                filtered.append(m)

        if order == "desc":
            filtered = list(reversed(filtered))

        total = len(filtered)
        page = filtered[offset : offset + limit]
        return {
            "channel": channel,
            "total": total,
            "offset": offset,
            "limit": limit,
            "messages": page,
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
            or channel["name"].replace("Direct Message with ", "").strip()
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
        channel["attachment_count"] = sum(len(m["attachments"]) for m in existing)
        if existing:
            channel["first_timestamp"] = existing[0]["timestamp"]
            channel["last_timestamp"] = existing[-1]["timestamp"]

        return {
            "ok": True,
            "added": added,
            "skipped": len(parsed_msgs) - added,
            "author": resolved_author,
            "total": len(existing),
        }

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
    ) -> dict[str, Any]:
        q = query.strip().lower()
        matches: list[dict[str, Any]] = []

        for cid, msgs in self.messages_by_channel.items():
            if channel_id and cid != channel_id:
                continue
            ch = self.channels[cid]
            if guild_id and ch["guild_id"] != guild_id:
                continue
            if kind == "dm" and not ch["is_dm"]:
                continue
            if kind == "server" and ch["is_dm"]:
                continue

            for m in msgs:
                if has_attachments and not m["attachments"]:
                    continue
                if date_from and m["timestamp"] < date_from:
                    continue
                if date_to and m["timestamp"] > (date_to + " 23:59:59"):
                    continue
                if q:
                    if q not in m["content"].lower() and not any(q in a.lower() for a in m["attachments"]):
                        continue
                matches.append({
                    **m,
                    "channel_id": cid,
                    "channel_name": ch["name"],
                    "guild_name": ch["guild_name"],
                    "is_dm": ch["is_dm"],
                })

        matches.sort(key=lambda x: x["timestamp"], reverse=True)
        total = len(matches)
        return {
            "total": total,
            "offset": offset,
            "limit": limit,
            "results": matches[offset : offset + limit],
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
