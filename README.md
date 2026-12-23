# Discord Data Package Explorer

A fast, zero-dependency local web viewer for browsing your Discord Data Package (`package.zip` or extracted folder).

## Features
- **Works directly on `package.zip` or extracted folders** — no need to unzip first.
- **Finnish & English folder support** (`Tili`, `Viestit`, `Palvelimet`, `Mainokset`, `Toiminta`, `Toiminnot`, `Tukipyynnöt` and their English equivalents).
- **Messages (`Viestit`)**: Supports both modern `messages.json` and legacy `messages.csv`, channel/DM filtering, date range filters, attachments-only filter, and pagination.
- **Global Search**: Search across every DM and server channel and jump straight to the channel.
- **Overview & Stats**: Total messages, DM vs. server breakdown, monthly timeline, hourly activity chart, top channels, top servers, and top words.
- **Servers (`Palvelimet`)**: View all servers, channels you messaged in, and `audit-log.json`.
- **Account (`Tili`)**: Avatar, profile info, connected accounts, relationships/friends, and raw `user.json`.
- **Ads & Quests (`Mainokset`)**: Readable `traits.json` and `quests_user_status.json`.
- **Activity (`Toiminta` & `Toiminnot`)**: Safe streaming pagination and event-type filtering for large NDJSON analytics/reporting logs.
- **Support Tickets (`Tukipyynnöt`) & Raw File Explorer**: Browse any file inside the archive.

## How to Run

Open a terminal in this folder and run:

```powershell
python server.py
```

Or pass your `package.zip` directly:

```powershell
python server.py "C:\Users\Luka\Downloads\package.zip"
```

Your browser will open automatically at `http://127.0.0.1:8765`. All data stays 100% local on your machine.
