"""
Local persistence for Discord Data Package Explorer.
Stores settings (recent packages, timezone, custom ignored words) and
persisted merged/imported DM messages inside DiscordPraser/.discordpraser_data/.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any


def _safe_key(value: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "_", value.strip()).strip("_")
    return cleaned or "default"


def _atomic_write_text(path: Path, text: str) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


class LocalStore:
    """Thread-safe-friendly JSON file store under .discordpraser_data/."""

    def __init__(self, base_dir: Path | None = None) -> None:
        root = base_dir if base_dir is not None else Path(__file__).resolve().parent
        self.data_dir = root / ".discordpraser_data"
        self.settings_path = self.data_dir / "settings.json"
        self.merges_dir = self.data_dir / "merges"
        self.activity_cache_dir = self.data_dir / "activity_cache"
        self.unfurl_cache_path = self.data_dir / "unfurl_cache.json"

    def _ensure_dirs(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.merges_dir.mkdir(parents=True, exist_ok=True)
        self.activity_cache_dir.mkdir(parents=True, exist_ok=True)

    def load_settings(self) -> dict[str, Any]:
        settings = {
            "recent_packages": [],
            "timezone": "local",
            "ignored_words": [],
        }
        if not self.settings_path.is_file():
            return settings
        try:
            raw = json.loads(self.settings_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                if isinstance(raw.get("recent_packages"), list):
                    settings["recent_packages"] = [
                        str(p) for p in raw["recent_packages"] if isinstance(p, str) and p.strip()
                    ][:10]
                if isinstance(raw.get("timezone"), str) and raw["timezone"].strip():
                    settings["timezone"] = raw["timezone"].strip()
                if isinstance(raw.get("ignored_words"), list):
                    settings["ignored_words"] = sorted({
                        str(w).strip().lower()
                        for w in raw["ignored_words"]
                        if isinstance(w, str) and w.strip()
                    })
        except Exception:
            pass
        return settings

    def save_settings(self, settings: dict[str, Any]) -> dict[str, Any]:
        self._ensure_dirs()
        normalized = {
            "recent_packages": [
                str(p) for p in settings.get("recent_packages", []) if isinstance(p, str) and p.strip()
            ][:10],
            "timezone": str(settings.get("timezone") or "local").strip() or "local",
            "ignored_words": sorted({
                str(w).strip().lower()
                for w in settings.get("ignored_words", [])
                if isinstance(w, str) and w.strip()
            }),
        }
        _atomic_write_text(
            self.settings_path,
            json.dumps(normalized, ensure_ascii=False, indent=2),
        )
        return normalized

    def add_recent_package(self, path: str) -> dict[str, Any]:
        settings = self.load_settings()
        norm = str(Path(path).resolve())
        recents = [p for p in settings["recent_packages"] if p.lower() != norm.lower()]
        recents.insert(0, norm)
        settings["recent_packages"] = recents[:8]
        return self.save_settings(settings)

    def remove_recent_package(self, path: str) -> dict[str, Any]:
        settings = self.load_settings()
        target = path.strip().lower()
        settings["recent_packages"] = [
            p for p in settings["recent_packages"] if p.strip().lower() != target
        ]
        return self.save_settings(settings)

    def update_settings(
        self,
        timezone: str | None = None,
        ignored_words: list[str] | None = None,
        add_ignored: str | None = None,
        remove_ignored: str | None = None,
    ) -> dict[str, Any]:
        settings = self.load_settings()
        if timezone is not None and timezone.strip():
            settings["timezone"] = timezone.strip()
        if ignored_words is not None:
            settings["ignored_words"] = [str(w).strip().lower() for w in ignored_words if str(w).strip()]
        if add_ignored is not None:
            w = add_ignored.strip().lower()
            if w and w not in settings["ignored_words"]:
                settings["ignored_words"].append(w)
        if remove_ignored is not None:
            w = remove_ignored.strip().lower()
            settings["ignored_words"] = [x for x in settings["ignored_words"] if x != w]
        return self.save_settings(settings)

    # --- Persisted Merged DMs ---

    def _merge_file(self, pkg_key: str, channel_id: str) -> Path:
        return self.merges_dir / _safe_key(pkg_key) / f"{_safe_key(channel_id)}.json"

    def save_channel_merges(self, pkg_key: str, channel_id: str, imported_messages: list[dict[str, Any]]) -> None:
        self._ensure_dirs()
        target = self._merge_file(pkg_key, channel_id)
        if not imported_messages:
            if target.exists():
                target.unlink()
            return
        target.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "channel_id": channel_id,
            "messages": imported_messages,
        }
        _atomic_write_text(target, json.dumps(payload, ensure_ascii=False))

    def clear_channel_merges(self, pkg_key: str, channel_id: str) -> None:
        target = self._merge_file(pkg_key, channel_id)
        if target.exists():
            target.unlink()

    def load_all_merges(self, pkg_key: str) -> dict[str, list[dict[str, Any]]]:
        pkg_dir = self.merges_dir / _safe_key(pkg_key)
        if not pkg_dir.is_dir():
            return {}
        result: dict[str, list[dict[str, Any]]] = {}
        for f in pkg_dir.glob("*.json"):
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
                if isinstance(data, dict) and isinstance(data.get("messages"), list):
                    cid = str(data.get("channel_id") or f.stem)
                    result[cid] = data["messages"]
            except Exception:
                continue
        return result

    # --- Activity Insights Disk Cache ---

    def _activity_cache_file(self, cache_key: str) -> Path:
        return self.activity_cache_dir / f"{_safe_key(cache_key)}.json"

    def load_activity_cache(self, cache_key: str) -> dict[str, Any] | None:
        target = self._activity_cache_file(cache_key)
        if not target.is_file():
            return None
        try:
            data = json.loads(target.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except Exception:
            return None

    def save_activity_cache(self, cache_key: str, data: dict[str, Any]) -> None:
        self._ensure_dirs()
        target = self._activity_cache_file(cache_key)
        _atomic_write_text(target, json.dumps(data, ensure_ascii=False))

    # --- Persistent GIF Unfurl Cache ---

    def load_unfurl_cache(self) -> dict[str, dict[str, Any]]:
        if not self.unfurl_cache_path.is_file():
            return {}
        try:
            raw = json.loads(self.unfurl_cache_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return {
                    str(k): v
                    for k, v in raw.items()
                    if isinstance(k, str) and isinstance(v, dict) and v.get("ok") and v.get("media_url")
                }
        except Exception:
            pass
        return {}

    def save_unfurl_cache(self, cache: dict[str, dict[str, Any]], max_entries: int = 2000) -> None:
        self._ensure_dirs()
        ok_only = {
            k: v
            for k, v in cache.items()
            if isinstance(v, dict) and v.get("ok") and v.get("media_url")
        }
        if len(ok_only) > max_entries:
            keys = list(ok_only.keys())[-max_entries:]
            ok_only = {k: ok_only[k] for k in keys}
        _atomic_write_text(self.unfurl_cache_path, json.dumps(ok_only, ensure_ascii=False))
