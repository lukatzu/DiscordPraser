# Discord Data Package Explorer

A fast, zero-dependency local web viewer for exploring and analyzing your Discord Data Package (`package.zip` or extracted folder). Runs 100% locally using Python's standard library and vanilla HTML/CSS/JavaScript.

## Features

- **Direct ZIP & Folder Loading**: Open `package.zip` directly without extracting, or load an extracted package directory. Automatically recognizes localized Discord export folder structures (English, Finnish, and common European locales) and cleans DM display names.
- **Multi-Package Merge**: Combine older and newer Discord Data Packages (`Merge Package`) with automatic message-ID deduplication to recover deleted channels or older history.
- **Overview & Year-in-Review ("Wrapped")**:
  - Filter all statistics by **All Time** or a specific **Year**.
  - Daily activity heatmap (click any day to jump to its messages), monthly timeline, hourly activity, and weekday charts.
  - Busiest day, longest messaging streak, top channels, and top servers.
  - **Most Used Words** & **Most Used Phrases** (links and Discord tags excluded), **Top Emojis** (Unicode + custom), and **Top Shared Domains** — all clickable to search.
  - One-click **Custom Ignored Words** manager (persisted locally).
  - Export a standalone dark-themed HTML **Overview / Wrapped Report**.
- **Messages & Rich Rendering**:
  - Supports both modern `messages.json` and legacy `messages.csv`.
  - Renders Discord markdown (`**bold**`, `*italic*`, `__underline__`, `~~strikethrough~~`, inline/fenced code, blockquotes, click-to-reveal `||spoilers||`), resolved `@user` and `#channel` mentions, timezone-aware `<t:...>` dynamic timestamps, custom emojis (with `:name:` fallback), inline media previews, lightbox zoom, and Tenor/Giphy/Imgur/Klipy GIF unfurling.
  - **Per-Channel / Per-DM Stats**: Milestones (**First Message Ever** & **Longest Message** with jump-to-message), charts, top words/phrases/emojis/domains, and **Two-Way DM Insights** when a friend's DM export is merged (author share bar, conversation starters, median & average reply times, double-text/burst streaks, questions asked, night owl %, shouting count, and side-by-side signature words & phrases).
  - **DM Import / Merge & Export**: Import a friend's exported DM JSON or Discord `messages.json` / `messages.csv` (persisted locally across restarts, with one-click clear), and export any DM or server channel as **TXT**, **JSON**, or **HTML**.
- **Global Search & Jump to Context**: Search across all DMs and server channels with date and attachment filters, and jump directly to any matching message highlighted in its surrounding conversation.
- **Media & Links Gallery**: Browse all images, GIFs, videos, audio clips, links, and attachments both **per-channel** and **globally**, filtered by media type, channel kind, query, and date.
- **Activity Insights**: Streams Discord `analytics` NDJSON telemetry logs on demand to surface most played games, voice joins and tracked call duration, streams started, OS & client breakdown, reactions added, servers joined/left, and event timelines — alongside a raw event log inspector.
- **Timezone & Local Persistence**: Configurable display/stats timezone (defaults to your local system timezone), recent packages list, custom ignored words, and persisted DM merges stored locally in `.discordpraser_data/` (gitignored).
- **More Tools**: Account details (`user.json`, connections, relationships), Ads & Quests, Support Tickets, and a Raw File Explorer.

## Requirements

- Python **3.10+** (no third-party packages required)

## How to Run

Open a terminal in the `DiscordPraser` folder and run:

```powershell
python server.py
```

Or pass a `package.zip` or extracted folder directly:

```powershell
python server.py "C:\path\to\package.zip"
```

Optional flags:

```powershell
python server.py --host 127.0.0.1 --port 8765 --no-browser
```

Your browser will open automatically at `http://127.0.0.1:8765`.

## Project Structure

```text
DiscordPraser/
├── server.py             # Local HTTP server, REST API, GIF unfurler, and report exports
├── parser.py             # ZIP/folder reader, message & stats engine, media indexer
├── telemetry_accel.py    # Fast chunked telemetry scanner + ctypes loader for native C
├── storage.py            # Atomic local JSON persistence & Activity disk cache (.discordpraser_data/)
├── native/
│   ├── telemetry_fast.c  # Optional zero-dependency C11 telemetry scanner
│   └── build.py          # Auto-detects gcc/clang/cl and builds telemetry_fast.dll/.so/.dylib
├── static/
│   ├── index.html        # App shell and views
│   ├── app.js            # Frontend state, charts, markdown renderer, and API bindings
│   └── styles.css        # Dark Discord-inspired theme
└── README.md
```

## Optional Native C Accelerator

Activity Insights runs via a fast chunked byte scanner in Python and caches results to disk in `.discordpraser_data/activity_cache/` so repeat loads are instant.

If you have a C compiler (`gcc`, `clang`, or MSVC `cl`), you can optionally build the native C scanner for even faster first-time scans of multi-hundred-MB Activity logs:

```powershell
python native/build.py
```

When compiled, `telemetry_accel.py` loads `native/telemetry_fast.dll` (`.so` / `.dylib`) automatically via Python's built-in `ctypes`, and falls back seamlessly to Python if absent.

## Privacy

- All package parsing, indexing, search, and local persistence happen exclusively on your machine (`127.0.0.1`).
- Personal settings, recent paths, and merged DM caches are saved in `.discordpraser_data/`, which is excluded from Git via `.gitignore`.
- External network requests are only made by the browser when displaying remote media/custom emojis, or by `/api/unfurl` (restricted to Tenor, Giphy, Imgur, and Klipy) when previewing GIF links.
