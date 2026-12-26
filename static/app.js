/* Discord Data Package Explorer Frontend */

const state = {
  summary: null,
  settings: {
    timezone: "local",
    ignored_words: [],
    recent_packages: [],
  },
  localTzLabel: "Local (System)",
  recentPackages: [],
  overviewYear: "",
  mentionUsers: {},
  mentionChannels: {},
  channels: [],
  channelKind: "all",
  activeChannelId: null,
  chatMode: "chat", // "chat" | "media" | "stats"
  chatOffset: 0,
  chatLimit: 100,
  chatTotal: 0,
  chMediaType: "all",
  chMediaOffset: 0,
  chMediaLimit: 48,
  chMediaTotal: 0,
  gsearchOffset: 0,
  gsearchLimit: 50,
  gsearchTotal: 0,
  gmediaType: "all",
  gmediaOffset: 0,
  gmediaLimit: 48,
  gmediaTotal: 0,
  servers: [],
  activeServerId: null,
  activityFiles: [],
  activeActivityFile: null,
  activityOffset: 0,
  rawFiles: [],
  loadedTabs: new Set(),
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString();
}

function fmtBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function tzDisplayLabel() {
  const tz = state.settings?.timezone || "local";
  return tz === "local" ? state.localTzLabel : tz;
}

function parseTzOffsetMinutes(tzSpec) {
  if (!tzSpec || tzSpec === "local") return null; // use browser local
  const upper = tzSpec.trim().toUpperCase();
  if (upper === "UTC" || upper === "GMT" || upper === "UTC+0") return 0;
  const m = upper.match(/^UTC([+-])(\d{1,2})(?::(\d{2}))?$/);
  if (!m) return null;
  const sign = m[1] === "+" ? 1 : -1;
  return sign * (parseInt(m[2], 10) * 60 + parseInt(m[3] || "0", 10));
}

function formatDiscordTimestamp(unixSec, style) {
  const ms = Number(unixSec) * 1000;
  if (!Number.isFinite(ms)) return `<t:${unixSec}>`;
  const tzOffset = parseTzOffsetMinutes(state.settings?.timezone || "local");
  const d = tzOffset === null ? new Date(ms) : new Date(ms + tzOffset * 60000);
  const useUtc = tzOffset !== null;

  const pad = (n) => String(n).padStart(2, "0");
  const yr = useUtc ? d.getUTCFullYear() : d.getFullYear();
  const mo = pad((useUtc ? d.getUTCMonth() : d.getMonth()) + 1);
  const da = pad(useUtc ? d.getUTCDate() : d.getDate());
  const hr = pad(useUtc ? d.getUTCHours() : d.getHours());
  const mi = pad(useUtc ? d.getUTCMinutes() : d.getMinutes());
  const sc = pad(useUtc ? d.getUTCSeconds() : d.getSeconds());

  if (style === "R") {
    const diffSec = Math.round((ms - Date.now()) / 1000);
    const abs = Math.abs(diffSec);
    const suffix = diffSec >= 0 ? "from now" : "ago";
    if (abs < 60) return `${abs}s ${suffix}`;
    if (abs < 3600) return `${Math.round(abs / 60)}m ${suffix}`;
    if (abs < 86400) return `${Math.round(abs / 3600)}h ${suffix}`;
    if (abs < 86400 * 365) return `${Math.round(abs / 86400)}d ${suffix}`;
    return `${(abs / (86400 * 365)).toFixed(1)}y ${suffix}`;
  }
  if (style === "d" || style === "D") return `${yr}-${mo}-${da}`;
  if (style === "t") return `${hr}:${mi}`;
  if (style === "T") return `${hr}:${mi}:${sc}`;
  return `${yr}-${mo}-${da} ${hr}:${mi}`;
}

/* ==================== Discord Markdown & Mentions Renderer ==================== */

function applyQueryHighlight(htmlText, query) {
  if (!query || !query.trim()) return htmlText;
  const escapedQ = query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let re;
  try {
    re = new RegExp(`(${escapedQ})`, "gi");
  } catch (_) {
    return htmlText;
  }
  // Split by HTML tags and placeholders so we only highlight visible text
  return htmlText
    .split(/(<[^>]+>|\uE000\d+\uE001)/g)
    .map((part) => {
      if (!part || part.startsWith("<") || part.startsWith("\uE000")) return part;
      return part.replace(re, "<mark>$1</mark>");
    })
    .join("");
}

function renderMessageContent(text, query) {
  if (!text) return "";
  const tokens = [];
  const hold = (htmlSnippet) => {
    const idx = tokens.length;
    tokens.push(htmlSnippet);
    return `\uE000${idx}\uE001`;
  };

  let src = String(text);

  // 1. Fenced code blocks ```lang\n...\n```
  src = src.replace(/```(?:[a-zA-Z0-9_+-]+\n)?([\s\S]*?)```/g, (_, code) => {
    return hold(`<pre class="md-code-block">${esc(code.replace(/^\n|\n$/g, ""))}</pre>`);
  });

  // 2. Inline code `...`
  src = src.replace(/`([^`\n]+)`/g, (_, code) => {
    return hold(`<code class="md-inline-code">${esc(code)}</code>`);
  });

  // 3. URLs (protected before markdown so underscores/asterisks inside URLs aren't styled)
  src = src.replace(/https?:\/\/[^\s<>"'\]]+/gi, (rawUrl) => {
    let url = rawUrl;
    let trail = "";
    const m = url.match(/([.,!?;:]+)$/);
    if (m) {
      trail = m[1];
      url = url.slice(0, -trail.length);
    }
    return hold(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`) + trail;
  });

  // 4. Custom Discord emojis <:name:id> / <a:name:id>
  src = src.replace(/<(a?):([a-zA-Z0-9_]+):(\d+)>/g, (_, anim, name, id) => {
    const ext = anim ? "gif" : "webp";
    const url = `https://cdn.discordapp.com/emojis/${id}.${ext}?size=48`;
    return hold(
      `<img class="inline-emoji" src="${esc(url)}" alt=":${esc(name)}:" title=":${esc(name)}:" loading="lazy" referrerpolicy="no-referrer" data-emoji-name="${esc(name)}" />`
    );
  });

  // 5. Mentions & Dynamic Timestamps
  src = src.replace(/<@!?(\d+)>/g, (_, uid) => {
    const label = state.mentionUsers[uid] || uid;
    return hold(`<span class="md-mention" title="User ID: ${esc(uid)}">@${esc(label)}</span>`);
  });
  src = src.replace(/<#(\d+)>/g, (_, cid) => {
    const cname = state.mentionChannels[cid];
    if (cname) {
      return hold(
        `<span class="md-mention md-mention-channel" data-jump-channel="${esc(cid)}" title="Jump to #${esc(cname)}">#${esc(cname)}</span>`
      );
    }
    return hold(`<span class="md-mention">#${esc(cid)}</span>`);
  });
  src = src.replace(/<@&(\d+)>/g, (_, rid) => {
    return hold(`<span class="md-mention" title="Role ID: ${esc(rid)}">@role</span>`);
  });
  src = src.replace(/<t:(\d+)(?::([tTdDfFR]))?>/g, (_, ts, style) => {
    const formatted = formatDiscordTimestamp(ts, style || "f");
    const full = formatDiscordTimestamp(ts, "F");
    return hold(`<span class="md-timestamp" title="${esc(full)} (${esc(tzDisplayLabel())})">${esc(formatted)}</span>`);
  });

  // 6. Escape remaining plain text
  let safe = esc(src);

  // 7. Blockquotes (lines starting with "> ")
  safe = safe.replace(/(^|\n)&gt; ([^\n]+)/g, '$1<span class="md-quote">$2</span>');

  // 8. Inline Discord markdown
  safe = safe.replace(/\*\*([^*\n]+(?:\*(?!\*)[^*\n]*)*)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/__([^_\n]+)__/g, "<u>$1</u>");
  safe = safe.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
  safe = safe.replace(/\|\|([^|\n]+)\|\|/g, '<span class="md-spoiler" title="Click to reveal">$1</span>');
  safe = safe.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
  safe = safe.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?;:]|$)/g, "$1<em>$2</em>");

  // 9. Highlight search query safely
  safe = applyQueryHighlight(safe, query);

  // 10. Restore protected placeholders
  safe = safe.replace(/\uE000(\d+)\uE001/g, (_, idx) => tokens[Number(idx)] ?? "");
  return safe;
}

async function api(url, opts = {}) {
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

/* ==================== Loader & Settings ==================== */

async function init() {
  bindEvents();
  try {
    const status = await api("/api/status");
    if (status.local_tz_label) state.localTzLabel = status.local_tz_label;
    if (status.settings) applySettingsToUI(status.settings);
    state.recentPackages = status.recent_packages || [];
    renderRecentPackages(state.recentPackages);
    renderSuggestions(status.suggestions || []);
    if (status.loaded && status.summary) {
      onPackageLoaded(status.summary);
    } else {
      $("#loader-screen").classList.remove("hidden");
    }
  } catch (err) {
    showLoaderError(err.message);
  }
}

function applySettingsToUI(settings) {
  state.settings = {
    timezone: settings.timezone || "local",
    ignored_words: settings.ignored_words || [],
    recent_packages: settings.recent_packages || [],
  };
  const tzSel = $("#tz-select");
  if (tzSel) {
    const localOpt = tzSel.querySelector('option[value="local"]');
    if (localOpt) localOpt.textContent = state.localTzLabel;
    if ([...tzSel.options].some((o) => o.value === state.settings.timezone)) {
      tzSel.value = state.settings.timezone;
    }
  }
  const ignBtn = $("#btn-manage-ignored");
  if (ignBtn) {
    ignBtn.textContent = `Ignored words (${state.settings.ignored_words.length})`;
  }
  if (!$("#ignored-modal").classList.contains("hidden")) {
    renderIgnoredWordsModal();
  }
}

function renderRecentPackages(recents) {
  const box = $("#recent-box");
  const list = $("#recent-list");
  if (!recents || !recents.length) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  list.innerHTML = recents
    .map(
      (r) => `
      <div class="recent-row">
        <button class="suggestion-item" data-path="${esc(r.path)}" ${r.exists ? "" : 'title="Path not currently found on disk"'}>
          <span>${esc(r.path)}</span>
          <span class="pill ${r.exists ? "pill-accent" : ""}">${r.exists ? "Load" : "Missing"}</span>
        </button>
        <button class="recent-remove-btn" data-remove-recent="${esc(r.path)}" title="Remove from recent" type="button">×</button>
      </div>`
    )
    .join("");

  list.querySelectorAll(".suggestion-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("#pkg-path-input").value = btn.dataset.path;
      loadPackage(btn.dataset.path);
    });
  });
  list.querySelectorAll("[data-remove-recent]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const target = btn.dataset.removeRecent;
      const res = await api("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remove_recent: target }),
      });
      state.recentPackages = state.recentPackages.filter((x) => x.path.toLowerCase() !== target.toLowerCase());
      if (res.settings) applySettingsToUI(res.settings);
      renderRecentPackages(state.recentPackages);
    });
  });
}

function renderSuggestions(paths) {
  const box = $("#suggestions-box");
  const list = $("#suggestions-list");
  if (!paths.length) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  list.innerHTML = paths
    .map(
      (p) =>
        `<button class="suggestion-item" data-path="${esc(p)}"><span>${esc(p)}</span><span class="pill pill-accent">Load</span></button>`
    )
    .join("");
  list.querySelectorAll(".suggestion-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("#pkg-path-input").value = btn.dataset.path;
      loadPackage(btn.dataset.path);
    });
  });
}

function showLoaderError(msg) {
  const el = $("#loader-error");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.classList.remove("hidden");
}

async function loadPackage(path) {
  if (!path || !path.trim()) {
    showLoaderError("Please enter or browse to your package.zip or extracted folder.");
    return;
  }
  showLoaderError("");
  $("#loader-progress").classList.remove("hidden");
  $("#btn-load-pkg").disabled = true;
  try {
    const res = await api("/api/load", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: path.trim() }),
    });
    if (res.settings) applySettingsToUI(res.settings);
    if (res.recent_packages) {
      state.recentPackages = res.recent_packages;
      renderRecentPackages(state.recentPackages);
    }
    onPackageLoaded(res.summary);
  } catch (err) {
    showLoaderError(err.message);
  } finally {
    $("#loader-progress").classList.add("hidden");
    $("#btn-load-pkg").disabled = false;
  }
}

function onPackageLoaded(summary) {
  state.summary = summary;
  state.overviewYear = "";
  state.mentionUsers = summary.mention_users || {};
  state.mentionChannels = summary.mention_channels || {};
  state.loadedTabs.clear();
  state.activeChannelId = null;
  state.activeServerId = null;
  state.activeActivityFile = null;
  state.chatMode = "chat";

  $("#loader-screen").classList.add("hidden");
  $("#btn-cancel-loader").classList.remove("hidden");
  $("#app").classList.remove("hidden");

  const u = summary.user || {};
  $("#nav-username").textContent = u.global_name || u.username || "Discord Package";
  $("#nav-sub").textContent = u.username ? `@${u.username}` : summary.is_zip ? "ZIP Archive" : "Folder";

  if (summary.has_avatar) {
    $("#nav-avatar").src = `/api/avatar?t=${Date.now()}`;
    $("#nav-avatar").classList.remove("hidden");
    $("#nav-avatar-fallback").classList.add("hidden");
  } else {
    $("#nav-avatar").classList.add("hidden");
    $("#nav-avatar-fallback").classList.remove("hidden");
  }

  $("#badge-channels").textContent = fmtNum(summary.counts.channels);
  $("#badge-servers").textContent = fmtNum(summary.counts.servers);

  renderOverview(summary);
  switchView("overview");
}

async function updateSettingsAndRefresh(patch) {
  const res = await api("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (res.local_tz_label) state.localTzLabel = res.local_tz_label;
  if (res.settings) applySettingsToUI(res.settings);
  if (res.summary) {
    state.summary = res.summary;
    if (state.overviewYear) {
      await loadOverviewForYear(state.overviewYear);
    } else {
      renderOverview(state.summary);
    }
    // Refresh active secondary views if open
    if (state.activeChannelId) {
      if (state.chatMode === "chat") loadChannelMessages();
      else if (state.chatMode === "stats") loadChannelStats();
      else if (state.chatMode === "media") loadChannelMedia();
    }
    if (state.loadedTabs.has("media") && $("#view-media").classList.contains("active")) {
      loadGlobalMedia();
    }
    if ($("#view-search").classList.contains("active") && $("#gsearch-results").children.length) {
      runGlobalSearch();
    }
  }
}

/* ==================== Navigation ==================== */

function switchView(viewName) {
  $$(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === viewName));
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewName}`));

  if (!state.loadedTabs.has(viewName)) {
    state.loadedTabs.add(viewName);
    if (viewName === "messages") loadChannels();
    if (viewName === "media") loadGlobalMedia();
    if (viewName === "servers") loadServers();
    if (viewName === "account") loadAccount();
    if (viewName === "ads") loadAds();
    if (viewName === "activity") loadActivityFiles();
    if (viewName === "tickets") loadTickets();
    if (viewName === "files") loadRawFiles();
  }
}

function jumpToGlobalSearch(query, extra = {}) {
  switchView("search");
  $("#gsearch-q").value = query || "";
  $("#gsearch-kind").value = extra.kind || "all";
  $("#gsearch-from").value = extra.from || "";
  $("#gsearch-to").value = extra.to || "";
  $("#gsearch-att").checked = Boolean(extra.attachments);
  state.gsearchOffset = 0;
  runGlobalSearch();
}

/* ==================== Overview & Stats ==================== */

function renderOverview(summary) {
  $("#overview-source").textContent = summary.source_path;

  const sectionEntries = Object.entries(summary.sections || {});
  $("#overview-sections").innerHTML = sectionEntries
    .map(([key, folder]) => `<span class="pill pill-accent">${esc(folder)} (${esc(key)})</span>`)
    .join("");

  const st = summary.stats || {};
  const yearSel = $("#overview-year-select");
  const years = st.available_years || [];
  yearSel.innerHTML =
    '<option value="">All Time</option>' +
    years.map((y) => `<option value="${y}">${y} Wrapped</option>`).join("");
  yearSel.value = state.overviewYear || "";

  renderOverviewStats(st);
}

async function loadOverviewForYear(yearStr) {
  state.overviewYear = yearStr || "";
  const url = state.overviewYear
    ? `/api/stats?year=${encodeURIComponent(state.overviewYear)}`
    : "/api/stats";
  const st = await api(url);
  renderOverviewStats(st);
}

function renderBarChart(container, items, labelFn, titleFn) {
  if (!items || !items.length) {
    container.innerHTML = '<div class="empty-state">No timestamped messages.</div>';
    return;
  }
  const maxVal = Math.max(1, ...items.map((x) => x.value));
  container.innerHTML = items
    .map((item) => {
      const pct = Math.max(2, Math.round((item.value / maxVal) * 100));
      return `
        <div class="bar-col" title="${esc(titleFn(item))}">
          <div class="bar-fill" style="height:${pct}%"></div>
          <div class="bar-label">${esc(labelFn(item))}</div>
        </div>`;
    })
    .join("");
}

function renderHeatmap(container, subtitleEl, heatmap) {
  if (!heatmap || !heatmap.start || !heatmap.end) {
    if (subtitleEl) subtitleEl.textContent = "No dated messages available.";
    container.innerHTML = '<div class="muted">No activity data.</div>';
    return;
  }

  const dayMap = new Map(heatmap.days || []);
  const values = [...dayMap.values()];
  const maxVal = Math.max(1, ...values);
  if (subtitleEl) {
    const activeDays = values.filter((v) => v > 0).length;
    subtitleEl.textContent = `${heatmap.start} to ${heatmap.end} · ${fmtNum(activeDays)} active days (click a day to view messages)`;
  }

  const parseIso = (iso) => {
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d));
  };
  const fmtIso = (dt) => {
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const d = String(dt.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  };

  const startDt = parseIso(heatmap.start);
  const endDt = parseIso(heatmap.end);
  // Align grid start to Monday (0 = Mon ... 6 = Sun)
  const startDow = (startDt.getUTCDay() + 6) % 7;
  const gridStart = new Date(startDt.getTime() - startDow * 86400000);

  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const cols = [];
  const monthMarkers = [];
  let lastMonthKey = "";

  let cur = new Date(gridStart.getTime());
  let colIdx = 0;
  while (cur <= endDt) {
    const cells = [];
    for (let dow = 0; dow < 7; dow++) {
      const iso = fmtIso(cur);
      if (cur < startDt || cur > endDt) {
        cells.push('<span class="hm-cell hm-empty"></span>');
      } else {
        const cnt = dayMap.get(iso) || 0;
        let lvl = 0;
        if (cnt > 0) {
          const ratio = cnt / maxVal;
          lvl = ratio <= 0.25 ? 1 : ratio <= 0.5 ? 2 : ratio <= 0.75 ? 3 : 4;
        }
        const mKey = `${cur.getUTCFullYear()}-${cur.getUTCMonth()}`;
        if (dow === 0 && mKey !== lastMonthKey) {
          lastMonthKey = mKey;
          monthMarkers.push({ colIdx, label: monthNames[cur.getUTCMonth()] });
        }
        cells.push(
          `<span class="hm-cell hm-${lvl}${cnt > 0 ? " hm-clickable" : ""}" data-hm-date="${iso}" title="${iso}: ${fmtNum(cnt)} messages"></span>`
        );
      }
      cur = new Date(cur.getTime() + 86400000);
    }
    cols.push(`<div class="hm-col">${cells.join("")}</div>`);
    colIdx++;
  }

  const monthsHtml = monthMarkers
    .map((m) => `<span class="hm-month-lbl" style="left:${m.colIdx * 15}px">${m.label}</span>`)
    .join("");

  container.innerHTML = `
    <div class="hm-outer">
      <div class="hm-months">${monthsHtml}</div>
      <div class="hm-body">
        <div class="hm-day-labels">
          <span>Mon</span><span></span><span>Wed</span><span></span><span>Fri</span><span></span><span>Sun</span>
        </div>
        <div class="hm-grid">${cols.join("")}</div>
      </div>
    </div>`;

  container.querySelectorAll(".hm-cell.hm-clickable").forEach((cell) => {
    cell.addEventListener("click", () => {
      const d = cell.dataset.hmDate;
      jumpToGlobalSearch("", { from: d, to: d });
    });
  });
}

function renderWordOrPhrasePills(container, pairs, allowIgnore = true) {
  if (!pairs || !pairs.length) {
    container.innerHTML = '<span class="muted">No data available.</span>';
    return;
  }
  container.innerHTML = pairs
    .map(
      ([term, cnt]) => `
      <span class="pill pill-interactive">
        <button class="pill-btn" data-search-term="${esc(term)}" type="button" title="Search for &quot;${esc(term)}&quot;">
          <span>${esc(term)}</span> <span class="muted">(${fmtNum(cnt)})</span>
        </button>
        ${
          allowIgnore
            ? `<button class="pill-x" data-ignore-term="${esc(term)}" type="button" title="Ignore &quot;${esc(term)}&quot;">×</button>`
            : ""
        }
      </span>`
    )
    .join("");

  container.querySelectorAll("[data-search-term]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToGlobalSearch(btn.dataset.searchTerm));
  });
  container.querySelectorAll("[data-ignore-term]").forEach((btn) => {
    btn.addEventListener("click", () => updateSettingsAndRefresh({ add_ignored: btn.dataset.ignoreTerm }));
  });
}

function renderEmojiPills(container, emojis) {
  if (!emojis || !emojis.length) {
    container.innerHTML = '<span class="muted">No emojis found.</span>';
    return;
  }
  container.innerHTML = emojis
    .map((e) => {
      let iconHtml = `<span>${esc(e.label)}</span>`;
      let searchTerm = e.label;
      if (e.is_custom && e.id) {
        const ext = e.animated ? "gif" : "webp";
        const url = `https://cdn.discordapp.com/emojis/${e.id}.${ext}?size=48`;
        iconHtml = `<img class="emoji-pill-img" src="${esc(url)}" alt="${esc(e.label)}" loading="lazy" referrerpolicy="no-referrer" data-emoji-name="${esc(e.name)}" /> <span>${esc(e.label)}</span>`;
        searchTerm = `:${e.name}:`;
      }
      return `
        <span class="pill pill-interactive">
          <button class="pill-btn" data-search-term="${esc(searchTerm)}" type="button" title="Search for ${esc(e.label)}">
            ${iconHtml} <span class="muted">(${fmtNum(e.count)})</span>
          </button>
        </span>`;
    })
    .join("");

  container.querySelectorAll("img.emoji-pill-img").forEach((img) => {
    img.addEventListener("error", () => img.remove(), { once: true });
  });
  container.querySelectorAll("[data-search-term]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToGlobalSearch(btn.dataset.searchTerm));
  });
}

function renderDomainPills(container, domains) {
  if (!domains || !domains.length) {
    container.innerHTML = '<span class="muted">No shared links found.</span>';
    return;
  }
  container.innerHTML = domains
    .map(
      ([dom, cnt]) => `
      <span class="pill pill-interactive">
        <button class="pill-btn" data-search-term="${esc(dom)}" type="button" title="Search links from ${esc(dom)}">
          <span>${esc(dom)}</span> <span class="muted">(${fmtNum(cnt)})</span>
        </button>
      </span>`
    )
    .join("");

  container.querySelectorAll("[data-search-term]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToGlobalSearch(btn.dataset.searchTerm));
  });
}

function renderOverviewStats(st) {
  const busiest = st.busiest_day;
  const streak = st.longest_streak;

  const cards = [
    {
      label: "Total Messages",
      value: fmtNum(st.total_messages),
      sub: `${fmtNum(st.dm_messages)} DMs · ${fmtNum(st.server_messages)} Servers`,
    },
    { label: "Channels", value: fmtNum(st.total_channels), sub: st.year ? `Active in ${st.year}` : "With exported messages" },
    { label: "Servers", value: fmtNum(st.total_servers), sub: st.year ? `Active in ${st.year}` : "In Palvelimet / Servers" },
    {
      label: "Attachments & Links",
      value: fmtNum(st.total_attachments),
      sub: `${fmtNum(st.total_links || 0)} links shared`,
    },
    { label: "Words Written", value: fmtNum(st.total_words), sub: "Excluding URLs & tags" },
    {
      label: "Date Range",
      value: st.earliest_message ? st.earliest_message.slice(0, 10) : "—",
      sub: st.latest_message ? `to ${st.latest_message.slice(0, 10)}` : "No messages",
    },
    {
      label: "Busiest Day",
      value: busiest ? busiest.date : "—",
      sub: busiest ? `${fmtNum(busiest.count)} messages` : "No dated messages",
    },
    {
      label: "Longest Streak",
      value: streak ? `${fmtNum(streak.days)} days` : "—",
      sub: streak ? `${streak.start} → ${streak.end}` : "—",
    },
  ];
  $("#stats-cards").innerHTML = cards
    .map(
      (c) => `
      <div class="stat-card">
        <div class="stat-label">${esc(c.label)}</div>
        <div class="stat-value">${esc(c.value)}</div>
        <div class="stat-sub">${esc(c.sub)}</div>
      </div>`
    )
    .join("");

  // Heatmap
  renderHeatmap($("#chart-heatmap"), $("#heatmap-subtitle"), st.heatmap);

  // Monthly chart
  renderBarChart(
    $("#chart-monthly"),
    (st.by_month || []).map(([ym, cnt]) => ({ key: ym, value: cnt })),
    (it) => it.key.slice(2),
    (it) => `${it.key}: ${fmtNum(it.value)} messages`
  );

  // Hourly chart
  $("#hourly-chart-title").textContent = `Activity by Hour of Day (${tzDisplayLabel()})`;
  renderBarChart(
    $("#chart-hourly"),
    (st.by_hour || []).map((cnt, hr) => ({ key: hr, value: cnt })),
    (it) => (it.key % 3 === 0 ? String(it.key).padStart(2, "0") : ""),
    (it) => `${String(it.key).padStart(2, "0")}:00 — ${fmtNum(it.value)} messages`
  );

  // Weekday chart
  const wdNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  renderBarChart(
    $("#chart-weekday"),
    (st.by_weekday || []).map((cnt, idx) => ({ key: wdNames[idx], value: cnt })),
    (it) => it.key,
    (it) => `${it.key}: ${fmtNum(it.value)} messages`
  );

  // Top channels
  const topCh = st.top_channels || [];
  const maxCh = Math.max(1, ...topCh.map((c) => c.message_count));
  $("#top-channels-list").innerHTML = topCh.length
    ? topCh
        .map((c) => {
          const pct = Math.round((c.message_count / maxCh) * 100);
          const prefix = c.is_dm ? "@" : "#";
          const sub = c.guild_name ? ` (${c.guild_name})` : "";
          return `
            <div class="rank-row" data-jump-channel="${esc(c.id)}">
              <div class="rank-name">${prefix}${esc(c.name)}<span class="muted">${esc(sub)}</span></div>
              <div class="rank-bar-wrap"><div class="rank-bar" style="width:${pct}%"></div></div>
              <div class="rank-count">${fmtNum(c.message_count)}</div>
            </div>`;
        })
        .join("")
    : '<div class="muted">No channels found.</div>';

  $("#top-channels-list").querySelectorAll("[data-jump-channel]").forEach((el) => {
    el.addEventListener("click", () => jumpToChannel(el.dataset.jumpChannel));
  });

  // Top servers
  const topSrv = st.top_servers || [];
  const maxSrv = Math.max(1, ...topSrv.map((s) => s.message_count));
  $("#top-servers-list").innerHTML = topSrv.length
    ? topSrv
        .map((s) => {
          const pct = Math.round((s.message_count / maxSrv) * 100);
          return `
            <div class="rank-row" data-jump-server="${esc(s.id)}">
              <div class="rank-name">${esc(s.name)} <span class="muted">(${s.channel_count} ch)</span></div>
              <div class="rank-bar-wrap"><div class="rank-bar" style="width:${pct}%"></div></div>
              <div class="rank-count">${fmtNum(s.message_count)}</div>
            </div>`;
        })
        .join("")
    : '<div class="muted">No server messages found.</div>';

  $("#top-servers-list").querySelectorAll("[data-jump-server]").forEach((el) => {
    el.addEventListener("click", async () => {
      switchView("servers");
      await loadServers();
      selectServer(el.dataset.jumpServer);
    });
  });

  // Words, Phrases, Emojis, Domains
  renderWordOrPhrasePills($("#top-words-cloud"), st.top_words, true);
  renderWordOrPhrasePills($("#top-phrases-cloud"), st.top_phrases, true);
  renderEmojiPills($("#top-emojis-cloud"), st.top_emojis);
  renderDomainPills($("#top-domains-cloud"), st.top_domains);
}

/* ==================== Ignored Words Modal ==================== */

function openIgnoredModal() {
  renderIgnoredWordsModal();
  $("#ignored-modal").classList.remove("hidden");
  $("#ignored-add-input").focus();
}

function closeIgnoredModal() {
  $("#ignored-modal").classList.add("hidden");
}

function renderIgnoredWordsModal() {
  const list = $("#ignored-words-list");
  const words = state.settings?.ignored_words || [];
  if (!words.length) {
    list.innerHTML = '<span class="muted">No custom ignored words yet.</span>';
    return;
  }
  list.innerHTML = words
    .map(
      (w) => `
      <span class="pill pill-interactive">
        <span style="padding:4px 8px;">${esc(w)}</span>
        <button class="pill-x" data-unignore="${esc(w)}" type="button" title="Restore &quot;${esc(w)}&quot;">×</button>
      </span>`
    )
    .join("");
  list.querySelectorAll("[data-unignore]").forEach((btn) => {
    btn.addEventListener("click", () => updateSettingsAndRefresh({ remove_ignored: btn.dataset.unignore }));
  });
}

/* ==================== Messages ==================== */

async function loadChannels() {
  const q = $("#channel-search").value.trim();
  const data = await api(
    `/api/channels?kind=${encodeURIComponent(state.channelKind)}&q=${encodeURIComponent(q)}`
  );
  state.channels = data.channels || [];
  renderChannelList();
}

function renderChannelList() {
  const list = $("#channel-list");
  if (!state.channels.length) {
    list.innerHTML = '<div class="empty-state">No matching channels.</div>';
    return;
  }
  list.innerHTML = state.channels
    .map((c) => {
      const prefix = c.is_dm ? "@ " : "# ";
      const sub = (c.guild_name || c.type) + (c.imported_count ? ` · +${fmtNum(c.imported_count)} merged` : "");
      const active = c.id === state.activeChannelId ? "active" : "";
      return `
        <button class="list-item ${active}" data-cid="${esc(c.id)}">
          <div class="list-item-top">
            <span class="list-item-title">${prefix}${esc(c.name)}</span>
            <span class="list-item-count">${fmtNum(c.message_count)}</span>
          </div>
          <div class="list-item-sub">${esc(sub)}</div>
        </button>`;
    })
    .join("");

  list.querySelectorAll(".list-item").forEach((btn) => {
    btn.addEventListener("click", () => selectChannel(btn.dataset.cid));
  });
}

function setChatMode(mode) {
  state.chatMode = mode;
  $$("#chat-mode-tabs .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  $("#chat-controls-bar").classList.toggle("hidden", mode !== "chat");
  $("#chat-messages").classList.toggle("hidden", mode !== "chat");
  $("#chat-pagination").classList.toggle(
    "hidden",
    mode !== "chat" || state.chatTotal <= state.chatLimit
  );
  $("#channel-media-pane").classList.toggle("hidden", mode !== "media");
  $("#channel-stats-pane").classList.toggle("hidden", mode !== "stats");

  if (!state.activeChannelId) return;
  if (mode === "chat") {
    loadChannelMessages();
  } else if (mode === "media") {
    state.chMediaOffset = 0;
    loadChannelMedia();
  } else if (mode === "stats") {
    loadChannelStats();
  }
}

async function selectChannel(cid) {
  state.activeChannelId = cid;
  state.chatOffset = 0;
  state.chMediaOffset = 0;
  renderChannelList();
  if (state.chatMode === "chat") {
    await loadChannelMessages();
  } else if (state.chatMode === "media") {
    await loadChannelMessages(); // refresh header metadata
    await loadChannelMedia();
  } else if (state.chatMode === "stats") {
    await loadChannelMessages();
    await loadChannelStats();
  }
}

async function jumpToChannel(cid) {
  switchView("messages");
  if (!state.channels.length) await loadChannels();
  setChatMode("chat");
  await selectChannel(cid);
}

async function jumpToMessage(cid, msgId) {
  switchView("messages");
  if (!state.channels.length) await loadChannels();
  // Clear filters so the target message is guaranteed to be visible in context
  $("#chat-filter-q").value = "";
  $("#chat-filter-from").value = "";
  $("#chat-filter-to").value = "";
  $("#chat-filter-att").checked = false;

  state.activeChannelId = cid;
  state.chatOffset = 0;
  state.chatMode = "chat";
  $$("#chat-mode-tabs .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === "chat"));
  $("#chat-controls-bar").classList.remove("hidden");
  $("#chat-messages").classList.remove("hidden");
  $("#channel-media-pane").classList.add("hidden");
  $("#channel-stats-pane").classList.add("hidden");
  renderChannelList();

  await loadChannelMessages(msgId);
}

async function loadChannelMessages(aroundId = "") {
  if (!state.activeChannelId) return;
  const q = $("#chat-filter-q").value.trim();
  const from = $("#chat-filter-from").value;
  const to = $("#chat-filter-to").value;
  const att = $("#chat-filter-att").checked ? "1" : "0";
  const order = $("#chat-order").value;

  const params = new URLSearchParams({
    offset: String(state.chatOffset),
    limit: String(state.chatLimit),
    q,
    from,
    to,
    attachments: att,
    order,
  });
  if (aroundId) params.set("around", aroundId);

  const data = await api(`/api/channels/${encodeURIComponent(state.activeChannelId)}/messages?${params}`);
  const ch = data.channel;
  state.chatTotal = data.total;
  state.chatOffset = data.offset;

  const prefix = ch.is_dm ? "@" : "#";
  $("#chat-title").textContent = `${prefix}${ch.name}`;
  const parts = [
    ch.guild_name ? `Server: ${ch.guild_name}` : ch.type,
    `${fmtNum(data.total)} messages`,
    ch.imported_count ? `${fmtNum(ch.imported_count)} merged` : "",
    `ID: ${ch.id}`,
  ].filter(Boolean);
  $("#chat-meta").textContent = parts.join(" · ");

  $("#channel-header-actions").classList.remove("hidden");
  $("#dm-import-controls").classList.toggle("hidden", !ch.is_dm);
  $("#btn-clear-imports").classList.toggle("hidden", !(ch.is_dm && ch.imported_count > 0));

  const box = $("#chat-messages");
  if (!data.messages.length) {
    box.innerHTML = '<div class="empty-state">No messages match the current filters.</div>';
  } else {
    const authorName =
      state.summary?.user?.global_name || state.summary?.user?.username || "You";
    box.innerHTML = data.messages
      .map((m) => renderMessageCard(m, authorName, q, false))
      .join("");
    hydrateMediaIn(box);
    bindMessageInteractions(box);

    if (data.target_id) {
      const targetEl = box.querySelector(`.msg-card[data-msg-id="${CSS.escape(data.target_id)}"]`);
      if (targetEl) {
        targetEl.classList.add("msg-highlight");
        requestAnimationFrame(() => {
          targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
        });
      }
    } else {
      box.scrollTop = 0;
    }
  }

  const pag = $("#chat-pagination");
  if (state.chatMode === "chat" && state.chatTotal > state.chatLimit) {
    pag.classList.remove("hidden");
    const start = state.chatOffset + 1;
    const end = Math.min(state.chatOffset + state.chatLimit, state.chatTotal);
    $("#chat-page-info").textContent = `Showing ${fmtNum(start)}–${fmtNum(end)} of ${fmtNum(state.chatTotal)}`;
    $("#chat-prev").disabled = state.chatOffset <= 0;
    $("#chat-next").disabled = state.chatOffset + state.chatLimit >= state.chatTotal;
  } else {
    pag.classList.add("hidden");
  }
}

function renderMessageCard(m, defaultAuthorName, highlightQuery, showChannelTag) {
  const authorName = m.author || defaultAuthorName;
  const importedCls = m.imported ? " msg-imported" : "";
  const tsText = m.timestamp_local || m.timestamp;
  const chTag = showChannelTag
    ? `<span class="msg-channel-tag" data-jump-channel="${esc(m.channel_id)}">${m.is_dm ? "@" : "#"}${esc(m.channel_name)}${m.guild_name ? " · " + esc(m.guild_name) : ""}</span>`
    : "";
  const jumpBtn =
    showChannelTag && m.id
      ? `<button class="msg-jump-btn" type="button" data-jump-msg-cid="${esc(m.channel_id)}" data-jump-msg-id="${esc(m.id)}">Jump to message →</button>`
      : "";

  const mediaHtml = buildMediaHtml(m);

  return `
    <div class="msg-card${importedCls}" data-msg-id="${esc(m.id)}">
      <div class="msg-head">
        <span class="msg-author">${esc(authorName)}</span>
        <span class="msg-time" title="Raw: ${esc(m.timestamp)}">${esc(tsText)}</span>
        ${chTag}
        ${jumpBtn}
        <span class="msg-id">${esc(m.id)}</span>
      </div>
      ${m.content ? `<div class="msg-body">${renderMessageContent(m.content, highlightQuery)}</div>` : '<div class="muted">(no text content)</div>'}
      ${mediaHtml ? `<div class="msg-attachments">${mediaHtml}</div>` : ""}
    </div>`;
}

function bindMessageInteractions(container) {
  container.querySelectorAll(".md-spoiler").forEach((el) => {
    el.addEventListener("click", () => el.classList.toggle("revealed"));
  });
  container.querySelectorAll(".md-mention-channel[data-jump-channel]").forEach((el) => {
    el.addEventListener("click", () => jumpToChannel(el.dataset.jumpChannel));
  });
  container.querySelectorAll("img.inline-emoji").forEach((img) => {
    img.addEventListener(
      "error",
      () => {
        const span = document.createElement("span");
        span.className = "md-inline-code";
        span.textContent = `:${img.dataset.emojiName || "emoji"}:`;
        img.replaceWith(span);
      },
      { once: true }
    );
  });
}

/* ==================== Per-Channel Mini-Stats ==================== */

async function loadChannelStats() {
  if (!state.activeChannelId) return;
  const pane = $("#channel-stats-pane");
  pane.innerHTML = '<div class="empty-state">Computing channel statistics…</div>';
  try {
    const st = await api(`/api/stats?channel_id=${encodeURIComponent(state.activeChannelId)}`);
    renderChannelStats(pane, st);
  } catch (err) {
    pane.innerHTML = `<div class="empty-state">Failed to load stats: ${esc(err.message)}</div>`;
  }
}

function renderChannelStats(pane, st) {
  const busiest = st.busiest_day;
  const streak = st.longest_streak;
  const cards = [
    { label: "Messages", value: fmtNum(st.total_messages), sub: st.channel?.is_dm ? "DM conversation" : "Channel messages" },
    { label: "Words", value: fmtNum(st.total_words), sub: "Excluding URLs & tags" },
    { label: "Attachments", value: fmtNum(st.total_attachments), sub: `${fmtNum(st.total_links || 0)} links shared` },
    {
      label: "Date Range",
      value: st.earliest_message ? st.earliest_message.slice(0, 10) : "—",
      sub: st.latest_message ? `to ${st.latest_message.slice(0, 10)}` : "—",
    },
    {
      label: "Busiest Day",
      value: busiest ? busiest.date : "—",
      sub: busiest ? `${fmtNum(busiest.count)} messages` : "—",
    },
    {
      label: "Longest Streak",
      value: streak ? `${fmtNum(streak.days)} days` : "—",
      sub: streak ? `${streak.start} → ${streak.end}` : "—",
    },
  ];

  const authors = st.by_author || [];
  const palette = ["#5865f2", "#23a55a", "#f0b232", "#eb459e", "#00a8fc", "#ed4245"];
  const authorSection =
    authors.length > 1
      ? `
      <div class="card">
        <h3>Message Breakdown by Author</h3>
        <div class="author-bar">
          ${authors
            .map(
              (a, i) =>
                `<div class="author-seg" style="width:${a.pct}%;background:${palette[i % palette.length]}" title="${esc(a.author)}: ${fmtNum(a.count)} (${a.pct}%)"></div>`
            )
            .join("")}
        </div>
        <div class="author-legend">
          ${authors
            .map(
              (a, i) => `
              <span>
                <span class="author-dot" style="background:${palette[i % palette.length]}"></span>
                <strong>${esc(a.author)}</strong>${a.is_self ? ' <span class="muted">(You)</span>' : ""}:
                ${fmtNum(a.count)} msgs (${a.pct}%) · ${fmtNum(a.words)} words
              </span>`
            )
            .join("")}
        </div>
      </div>`
      : "";

  pane.innerHTML = `
    <div class="stats-grid" style="margin-bottom:0;">
      ${cards
        .map(
          (c) => `
        <div class="stat-card">
          <div class="stat-label">${esc(c.label)}</div>
          <div class="stat-value">${esc(c.value)}</div>
          <div class="stat-sub">${esc(c.sub)}</div>
        </div>`
        )
        .join("")}
    </div>
    ${authorSection}
    <div class="charts-grid" style="margin-bottom:0;">
      <div class="card" style="margin-bottom:0;">
        <h3>Messages Over Time (Monthly)</h3>
        <div id="ch-stat-monthly" class="bar-chart horizontal-scroll"></div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <h3>Activity by Hour (${esc(tzDisplayLabel())})</h3>
        <div id="ch-stat-hourly" class="bar-chart"></div>
      </div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <h3>Activity by Day of Week</h3>
      <div id="ch-stat-weekday" class="bar-chart bar-chart-compact"></div>
    </div>
    <div class="charts-grid" style="margin-bottom:0;">
      <div class="card" style="margin-bottom:0;">
        <h3>Most Used Words</h3>
        <div id="ch-stat-words" class="pill-row"></div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <h3>Most Used Phrases</h3>
        <div id="ch-stat-phrases" class="pill-row"></div>
      </div>
    </div>
    <div class="charts-grid" style="margin-bottom:0;">
      <div class="card" style="margin-bottom:0;">
        <h3>Top Emojis</h3>
        <div id="ch-stat-emojis" class="pill-row"></div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <h3>Top Shared Domains</h3>
        <div id="ch-stat-domains" class="pill-row"></div>
      </div>
    </div>`;

  renderBarChart(
    pane.querySelector("#ch-stat-monthly"),
    (st.by_month || []).map(([ym, cnt]) => ({ key: ym, value: cnt })),
    (it) => it.key.slice(2),
    (it) => `${it.key}: ${fmtNum(it.value)} messages`
  );
  renderBarChart(
    pane.querySelector("#ch-stat-hourly"),
    (st.by_hour || []).map((cnt, hr) => ({ key: hr, value: cnt })),
    (it) => (it.key % 3 === 0 ? String(it.key).padStart(2, "0") : ""),
    (it) => `${String(it.key).padStart(2, "0")}:00 — ${fmtNum(it.value)} messages`
  );
  const wdNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  renderBarChart(
    pane.querySelector("#ch-stat-weekday"),
    (st.by_weekday || []).map((cnt, idx) => ({ key: wdNames[idx], value: cnt })),
    (it) => it.key,
    (it) => `${it.key}: ${fmtNum(it.value)} messages`
  );
  renderWordOrPhrasePills(pane.querySelector("#ch-stat-words"), st.top_words, true);
  renderWordOrPhrasePills(pane.querySelector("#ch-stat-phrases"), st.top_phrases, true);
  renderEmojiPills(pane.querySelector("#ch-stat-emojis"), st.top_emojis);
  renderDomainPills(pane.querySelector("#ch-stat-domains"), st.top_domains);
}

/* ==================== Media & Links Gallery (Channel + Global) ==================== */

const GALLERY_TYPES = [
  { key: "all", label: "All" },
  { key: "image", label: "Images" },
  { key: "gif", label: "GIFs" },
  { key: "video", label: "Videos" },
  { key: "audio", label: "Audio" },
  { key: "link", label: "Links" },
  { key: "file", label: "Files" },
];

function renderGalleryTypeTabs(container, counts, activeType, onSelect) {
  container.innerHTML = GALLERY_TYPES.map((t) => {
    const cnt = counts ? counts[t.key] ?? 0 : 0;
    const active = t.key === activeType ? "active" : "";
    return `<button class="gallery-type-pill ${active}" data-gtype="${t.key}" type="button">${t.label} (${fmtNum(cnt)})</button>`;
  }).join("");
  container.querySelectorAll("[data-gtype]").forEach((btn) => {
    btn.addEventListener("click", () => onSelect(btn.dataset.gtype));
  });
}

function renderGalleryCard(item, showChannel) {
  let previewHtml = "";
  if (item.media_type === "image" || (item.media_type === "gif" && !item.needs_unfurl)) {
    previewHtml = `
      <div class="media-item">
        <img class="media-img" src="${esc(item.url)}" alt="${esc(item.filename)}" loading="lazy" referrerpolicy="no-referrer" data-lightbox="${esc(item.url)}" data-fallback-name="${esc(item.filename)}" />
      </div>`;
  } else if (item.media_type === "gif" && item.needs_unfurl) {
    previewHtml = `
      <div class="media-item gif-unfurl" data-unfurl-url="${esc(item.url)}">
        <div class="gif-placeholder">🎞️ Loading GIF…</div>
      </div>`;
  } else if (item.media_type === "video") {
    previewHtml = `<video class="media-video" src="${esc(item.url)}" controls preload="metadata" referrerpolicy="no-referrer"></video>`;
  } else if (item.media_type === "audio") {
    previewHtml = `
      <div class="gallery-preview-icon">
        <span class="g-emoji">🎵</span>
        <audio class="media-audio" src="${esc(item.url)}" controls preload="metadata" style="max-width:210px;"></audio>
      </div>`;
  } else {
    const emoji = item.media_type === "file" ? "📎" : "🔗";
    previewHtml = `
      <a class="gallery-preview-icon" href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">
        <span class="g-emoji">${emoji}</span>
        <span class="g-domain">${esc(item.domain || item.filename)}</span>
      </a>`;
  }

  const chLabel = showChannel
    ? `${item.is_dm ? "@" : "#"}${item.channel_name}`
    : item.author;

  return `
    <div class="gallery-card">
      <div class="gallery-preview">${previewHtml}</div>
      <div class="gallery-meta">
        <a class="gallery-title" href="${esc(item.url)}" target="_blank" rel="noopener noreferrer" title="${esc(item.url)}">${esc(item.filename || item.domain || item.url)}</a>
        <div class="gallery-snippet" title="${esc(item.content_snippet)}">${esc(chLabel)} · ${esc((item.timestamp_local || item.timestamp).slice(0, 16))}</div>
        <div class="gallery-footer">
          <span>${esc(item.domain || item.media_type)}</span>
          ${
            item.message_id
              ? `<button class="msg-jump-btn" type="button" data-jump-msg-cid="${esc(item.channel_id)}" data-jump-msg-id="${esc(item.message_id)}">Jump →</button>`
              : ""
          }
        </div>
      </div>
    </div>`;
}

async function loadChannelMedia() {
  if (!state.activeChannelId) return;
  const q = $("#ch-media-q").value.trim();
  const params = new URLSearchParams({
    channel_id: state.activeChannelId,
    type: state.chMediaType,
    q,
    offset: String(state.chMediaOffset),
    limit: String(state.chMediaLimit),
  });
  const data = await api(`/api/media?${params}`);
  state.chMediaTotal = data.total;

  renderGalleryTypeTabs($("#ch-media-type-tabs"), data.counts, state.chMediaType, (newType) => {
    state.chMediaType = newType;
    state.chMediaOffset = 0;
    loadChannelMedia();
  });

  const grid = $("#ch-media-grid");
  if (!data.items.length) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;">No media or links match this filter.</div>';
  } else {
    grid.innerHTML = data.items.map((it) => renderGalleryCard(it, false)).join("");
    hydrateMediaIn(grid);
    grid.querySelectorAll("[data-jump-msg-id]").forEach((btn) => {
      btn.addEventListener("click", () => jumpToMessage(btn.dataset.jumpMsgCid, btn.dataset.jumpMsgId));
    });
  }

  const pag = $("#ch-media-pagination");
  if (state.chMediaTotal > state.chMediaLimit) {
    pag.classList.remove("hidden");
    const start = state.chMediaOffset + 1;
    const end = Math.min(state.chMediaOffset + state.chMediaLimit, state.chMediaTotal);
    $("#ch-media-page-info").textContent = `Showing ${fmtNum(start)}–${fmtNum(end)} of ${fmtNum(state.chMediaTotal)}`;
    $("#ch-media-prev").disabled = state.chMediaOffset <= 0;
    $("#ch-media-next").disabled = state.chMediaOffset + state.chMediaLimit >= state.chMediaTotal;
  } else {
    pag.classList.add("hidden");
  }
}

async function loadGlobalMedia() {
  const q = $("#gmedia-q").value.trim();
  const kind = $("#gmedia-kind").value;
  const from = $("#gmedia-from").value;
  const to = $("#gmedia-to").value;
  const params = new URLSearchParams({
    type: state.gmediaType,
    kind,
    q,
    from,
    to,
    offset: String(state.gmediaOffset),
    limit: String(state.gmediaLimit),
  });

  $("#gmedia-meta").textContent = "Loading media & links…";
  const data = await api(`/api/media?${params}`);
  state.gmediaTotal = data.total;
  $("#gmedia-meta").textContent = `Found ${fmtNum(data.total)} items.`;

  renderGalleryTypeTabs($("#gmedia-type-tabs"), data.counts, state.gmediaType, (newType) => {
    state.gmediaType = newType;
    state.gmediaOffset = 0;
    loadGlobalMedia();
  });

  const grid = $("#gmedia-grid");
  if (!data.items.length) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;">No matching media or links found.</div>';
  } else {
    grid.innerHTML = data.items.map((it) => renderGalleryCard(it, true)).join("");
    hydrateMediaIn(grid);
    grid.querySelectorAll("[data-jump-msg-id]").forEach((btn) => {
      btn.addEventListener("click", () => jumpToMessage(btn.dataset.jumpMsgCid, btn.dataset.jumpMsgId));
    });
  }

  const pag = $("#gmedia-pagination");
  if (state.gmediaTotal > state.gmediaLimit) {
    pag.classList.remove("hidden");
    const start = state.gmediaOffset + 1;
    const end = Math.min(state.gmediaOffset + state.gmediaLimit, state.gmediaTotal);
    $("#gmedia-page-info").textContent = `Showing ${fmtNum(start)}–${fmtNum(end)} of ${fmtNum(state.gmediaTotal)}`;
    $("#gmedia-prev").disabled = state.gmediaOffset <= 0;
    $("#gmedia-next").disabled = state.gmediaOffset + state.gmediaLimit >= state.gmediaTotal;
  } else {
    pag.classList.add("hidden");
  }
}

/* ==================== Inline Media Rendering & Unfurling ==================== */

const IMAGE_EXTS = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
const VIDEO_EXTS = /\.(mp4|webm|mov|m4v)$/i;
const AUDIO_EXTS = /\.(mp3|ogg|wav|flac|m4a)$/i;
const UNFURL_HOSTS = /^(www\.)?(tenor\.com|giphy\.com|imgur\.com|klipy\.com)$/i;

function getUrlPathAndName(url) {
  try {
    const u = new URL(url);
    const pathname = u.pathname || "";
    const filename = decodeURIComponent(pathname.split("/").pop() || url);
    return { host: u.hostname.toLowerCase(), pathname, filename };
  } catch (_) {
    return { host: "", pathname: url, filename: url };
  }
}

function renderDirectMedia(url) {
  const { pathname, filename } = getUrlPathAndName(url);
  if (IMAGE_EXTS.test(pathname)) {
    return `
      <div class="media-item">
        <img class="media-img" src="${esc(url)}" alt="${esc(filename)}" loading="lazy" referrerpolicy="no-referrer" data-lightbox="${esc(url)}" data-fallback-name="${esc(filename)}" />
        <a class="media-caption" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(filename)}</a>
      </div>`;
  }
  if (VIDEO_EXTS.test(pathname)) {
    return `
      <div class="media-item">
        <video class="media-video" src="${esc(url)}" controls preload="metadata" referrerpolicy="no-referrer"></video>
        <a class="media-caption" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(filename)}</a>
      </div>`;
  }
  if (AUDIO_EXTS.test(pathname)) {
    return `
      <div class="media-item">
        <audio class="media-audio" src="${esc(url)}" controls preload="metadata"></audio>
        <a class="media-caption" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(filename)}</a>
      </div>`;
  }
  return `<a class="att-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">📎 ${esc(filename)}</a>`;
}

function buildMediaHtml(m) {
  const seen = new Set();
  const parts = [];

  for (const url of m.attachments || []) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    parts.push(renderDirectMedia(url));
  }

  if (m.content) {
    const urls = m.content.match(/https?:\/\/[^\s<>()]+/g) || [];
    for (let raw of urls) {
      raw = raw.replace(/[.,!?;:]+$/, "");
      if (seen.has(raw)) continue;
      const { host, pathname } = getUrlPathAndName(raw);
      if (IMAGE_EXTS.test(pathname) || VIDEO_EXTS.test(pathname) || AUDIO_EXTS.test(pathname)) {
        seen.add(raw);
        parts.push(renderDirectMedia(raw));
      } else if (UNFURL_HOSTS.test(host)) {
        seen.add(raw);
        parts.push(
          `<div class="media-item gif-unfurl" data-unfurl-url="${esc(raw)}">
            <div class="gif-placeholder">🎞️ Loading GIF…</div>
          </div>`
        );
      }
    }
  }
  return parts.join("");
}

const unfurlCache = new Map();
let unfurlObserver = null;

function hydrateMediaIn(container) {
  container.querySelectorAll("img.media-img").forEach((img) => {
    img.addEventListener("click", () => openLightbox(img.dataset.lightbox || img.src));
    img.addEventListener(
      "error",
      () => {
        const url = img.dataset.lightbox || img.src;
        const name = img.dataset.fallbackName || "Attachment";
        const isDiscordCdn = /discordapp\.(com|net)/i.test(url);
        const wrap = img.closest(".media-item");
        if (!wrap) return;
        wrap.innerHTML = `
          <div class="media-fallback">
            <span>🖼️ <strong>${esc(name)}</strong> could not be loaded${isDiscordCdn ? " (Discord CDN links expire after ~24h)" : ""}.</span>
            <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Try opening original link ↗</a>
          </div>`;
      },
      { once: true }
    );
  });

  const nodes = container.querySelectorAll(".gif-unfurl[data-unfurl-url]");
  if (!nodes.length) return;

  if (!unfurlObserver) {
    unfurlObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const el = entry.target;
            unfurlObserver.unobserve(el);
            unfurlNode(el);
          }
        }
      },
      { rootMargin: "300px" }
    );
  }
  nodes.forEach((el) => unfurlObserver.observe(el));
}

async function unfurlNode(el) {
  const url = el.dataset.unfurlUrl;
  if (!url) return;

  let data = unfurlCache.get(url);
  if (!data) {
    try {
      const res = await fetch(`/api/unfurl?url=${encodeURIComponent(url)}`);
      data = await res.json();
    } catch (_) {
      data = { ok: false };
    }
    unfurlCache.set(url, data);
  }

  if (!data.ok || !data.media_url) {
    el.innerHTML = `<a class="att-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">🎞️ ${esc(url)}</a>`;
    return;
  }

  if (data.media_type === "video") {
    el.innerHTML = `
      <video class="media-video" src="${esc(data.media_url)}" autoplay loop muted playsinline controls referrerpolicy="no-referrer"></video>
      <a class="media-caption" href="${esc(url)}" target="_blank" rel="noopener noreferrer">GIF ↗</a>`;
  } else {
    el.innerHTML = `
      <img class="media-img" src="${esc(data.media_url)}" alt="GIF" loading="lazy" referrerpolicy="no-referrer" data-lightbox="${esc(data.media_url)}" data-fallback-name="GIF" />
      <a class="media-caption" href="${esc(url)}" target="_blank" rel="noopener noreferrer">GIF ↗</a>`;
    hydrateMediaIn(el);
  }
}

function openLightbox(url) {
  $("#lightbox-img").src = url;
  $("#lightbox-link").href = url;
  $("#lightbox").classList.remove("hidden");
}

function closeLightbox() {
  $("#lightbox").classList.add("hidden");
  $("#lightbox-img").src = "";
}

/* ==================== Global Search ==================== */

async function runGlobalSearch() {
  const q = $("#gsearch-q").value.trim();
  const kind = $("#gsearch-kind").value;
  const from = $("#gsearch-from").value;
  const to = $("#gsearch-to").value;
  const att = $("#gsearch-att").checked ? "1" : "0";

  const params = new URLSearchParams({
    q,
    kind,
    from,
    to,
    attachments: att,
    offset: String(state.gsearchOffset),
    limit: String(state.gsearchLimit),
  });

  $("#gsearch-meta").textContent = "Searching…";
  const data = await api(`/api/search?${params}`);
  state.gsearchTotal = data.total;
  $("#gsearch-meta").textContent = `Found ${fmtNum(data.total)} matching messages.`;

  const box = $("#gsearch-results");
  const authorName = state.summary?.user?.global_name || state.summary?.user?.username || "You";
  if (!data.results.length) {
    box.innerHTML = '<div class="empty-state">No messages matched your search.</div>';
  } else {
    box.innerHTML = data.results.map((m) => renderMessageCard(m, authorName, q, true)).join("");
    hydrateMediaIn(box);
    bindMessageInteractions(box);
    box.querySelectorAll(".msg-channel-tag[data-jump-channel]").forEach((el) => {
      el.addEventListener("click", () => jumpToChannel(el.dataset.jumpChannel));
    });
    box.querySelectorAll("[data-jump-msg-id]").forEach((btn) => {
      btn.addEventListener("click", () => jumpToMessage(btn.dataset.jumpMsgCid, btn.dataset.jumpMsgId));
    });
  }

  const pag = $("#gsearch-pagination");
  if (state.gsearchTotal > state.gsearchLimit) {
    pag.classList.remove("hidden");
    const start = state.gsearchOffset + 1;
    const end = Math.min(state.gsearchOffset + state.gsearchLimit, state.gsearchTotal);
    $("#gsearch-page-info").textContent = `Showing ${fmtNum(start)}–${fmtNum(end)} of ${fmtNum(state.gsearchTotal)}`;
    $("#gsearch-prev").disabled = state.gsearchOffset <= 0;
    $("#gsearch-next").disabled = state.gsearchOffset + state.gsearchLimit >= state.gsearchTotal;
  } else {
    pag.classList.add("hidden");
  }
}

/* ==================== Servers ==================== */

async function loadServers() {
  const data = await api("/api/servers");
  state.servers = data.servers || [];
  renderServerList();
}

function renderServerList() {
  const q = $("#server-search").value.trim().toLowerCase();
  const filtered = state.servers.filter(
    (s) => !q || s.name.toLowerCase().includes(q) || s.id.includes(q)
  );
  const list = $("#server-list");
  if (!filtered.length) {
    list.innerHTML = '<div class="empty-state">No servers found.</div>';
    return;
  }
  list.innerHTML = filtered
    .map(
      (s) => `
      <button class="list-item ${s.id === state.activeServerId ? "active" : ""}" data-sid="${esc(s.id)}">
        <div class="list-item-top">
          <span class="list-item-title">${esc(s.name)}</span>
          <span class="list-item-count">${fmtNum(s.message_count)}</span>
        </div>
        <div class="list-item-sub">${s.channel_count} channels · ID ${esc(s.id)}</div>
      </button>`
    )
    .join("");
  list.querySelectorAll(".list-item").forEach((btn) => {
    btn.addEventListener("click", () => selectServer(btn.dataset.sid));
  });
}

async function selectServer(sid) {
  state.activeServerId = sid;
  renderServerList();
  const detail = await api(`/api/servers/${encodeURIComponent(sid)}`);
  const pane = $("#server-detail");

  const chHtml = (detail.channels || []).length
    ? detail.channels
        .map(
          (c) => `
          <div class="rank-row" data-jump-channel="${esc(c.id)}">
            <div class="rank-name">#${esc(c.name)} <span class="muted">(${esc(c.type)})</span></div>
            <div class="rank-count">${fmtNum(c.message_count)} msgs</div>
          </div>`
        )
        .join("")
    : '<p class="muted">No exported message channels for this server.</p>';

  const auditHtml =
    detail.audit_log && (Array.isArray(detail.audit_log) ? detail.audit_log.length : Object.keys(detail.audit_log).length)
      ? `<pre class="json-view">${esc(JSON.stringify(detail.audit_log, null, 2))}</pre>`
      : '<p class="muted">No audit log entries.</p>';

  pane.innerHTML = `
    <div class="card">
      <h2 style="margin:0 0 6px;">${esc(detail.name)}</h2>
      <p class="muted">Server ID: <code>${esc(detail.id)}</code> · ${fmtNum(detail.message_count)} messages · ${detail.channel_count} channels · ${fmtNum(detail.audit_log_count)} audit entries</p>
    </div>
    <div class="card">
      <h3>Channels with Your Messages</h3>
      <div class="rank-list">${chHtml}</div>
    </div>
    <div class="card">
      <h3>Audit Log (audit-log.json)</h3>
      ${auditHtml}
    </div>`;

  pane.querySelectorAll("[data-jump-channel]").forEach((el) => {
    el.addEventListener("click", () => jumpToChannel(el.dataset.jumpChannel));
  });
}

/* ==================== Account ==================== */

async function loadAccount() {
  const data = await api("/api/account");
  const acc = data.account || {};
  const box = $("#account-content");

  if (!Object.keys(acc).length) {
    box.innerHTML = '<div class="empty-state">No Account (Tili/user.json) data found in this package.</div>';
    return;
  }

  const avatarHtml = data.has_avatar
    ? `<img class="profile-avatar" src="/api/avatar?t=${Date.now()}" alt="Avatar" />`
    : `<div class="brand-badge">DP</div>`;

  const fields = [
    ["User ID", acc.id],
    ["Username", acc.username],
    ["Display Name", acc.global_name],
    ["Email", acc.email],
    ["Phone", acc.phone],
    ["Verified", acc.verified],
    ["Connections", (acc.connections || []).length],
    ["Relationships", (acc.relationships || []).length],
  ].filter(([, v]) => v !== undefined && v !== null && v !== "");

  const connections = acc.connections || [];
  const relationships = acc.relationships || [];

  box.innerHTML = `
    <div class="card">
      <div class="profile-banner">
        ${avatarHtml}
        <div>
          <h2 style="margin:0;">${esc(acc.global_name || acc.username || "User")}</h2>
          <p class="muted">@${esc(acc.username || "")} · ID ${esc(acc.id || "")}</p>
        </div>
      </div>
      <div class="kv-grid">
        ${fields.map(([k, v]) => `<div class="kv-item"><div class="kv-key">${esc(k)}</div><div class="kv-val">${esc(v)}</div></div>`).join("")}
      </div>
    </div>

    ${
      connections.length
        ? `<div class="card">
            <h3>Connected Accounts (${connections.length})</h3>
            <table class="data-table">
              <thead><tr><th>Platform</th><th>Name</th><th>ID</th></tr></thead>
              <tbody>
                ${connections.map((c) => `<tr><td>${esc(c.type)}</td><td>${esc(c.name)}</td><td><code>${esc(c.id)}</code></td></tr>`).join("")}
              </tbody>
            </table>
          </div>`
        : ""
    }

    ${
      relationships.length
        ? `<div class="card">
            <h3>Relationships (${relationships.length})</h3>
            <table class="data-table">
              <thead><tr><th>User</th><th>Type</th><th>ID</th></tr></thead>
              <tbody>
                ${relationships.slice(0, 200).map((r) => {
                  const u = r.user || r;
                  const typeMap = { 1: "Friend", 2: "Blocked", 3: "Incoming", 4: "Outgoing" };
                  return `<tr><td>${esc(u.global_name || u.username || r.nickname || "Unknown")}</td><td>${esc(typeMap[r.type] || r.type)}</td><td><code>${esc(u.id || r.id)}</code></td></tr>`;
                }).join("")}
              </tbody>
            </table>
          </div>`
        : ""
    }

    <div class="card">
      <h3>Raw user.json</h3>
      <pre class="json-view">${esc(JSON.stringify(acc, null, 2))}</pre>
    </div>`;
}

/* ==================== Ads & Quests ==================== */

async function loadAds() {
  const data = await api("/api/ads");
  const ads = data.ads || {};
  const box = $("#ads-content");
  const keys = Object.keys(ads);

  if (!keys.length) {
    box.innerHTML = '<div class="empty-state">No Ads (Mainokset) data found in this package.</div>';
    return;
  }

  let html = "";
  for (const [fname, content] of Object.entries(ads)) {
    if (fname.toLowerCase().includes("traits") && Array.isArray(content)) {
      html += `
        <div class="card">
          <h3>${esc(fname)} (${content.length} traits)</h3>
          <div class="pill-row">
            ${content.map((t) => `<span class="pill">${esc(typeof t === "object" ? JSON.stringify(t) : t)}</span>`).join("")}
          </div>
        </div>`;
    } else {
      html += `
        <div class="card">
          <h3>${esc(fname)}</h3>
          <pre class="json-view">${esc(typeof content === "string" ? content : JSON.stringify(content, null, 2))}</pre>
        </div>`;
    }
  }
  box.innerHTML = html;
}

/* ==================== Activity & Activities ==================== */

async function loadActivityFiles() {
  const [actData, actsData] = await Promise.all([api("/api/activity"), api("/api/activities")]);
  const a1 = (actData.files || []).map((f) => ({ ...f, group: "Activity" }));
  const a2 = (actsData.activities || []).map((f) => ({ ...f, category: "Activities", group: "Activities" }));
  state.activityFiles = [...a1, ...a2];
  renderActivityFileList();
}

function renderActivityFileList() {
  const q = $("#activity-file-search").value.trim().toLowerCase();
  const filtered = state.activityFiles.filter(
    (f) => !q || f.name.toLowerCase().includes(q) || (f.category || "").toLowerCase().includes(q)
  );
  const list = $("#activity-file-list");
  if (!filtered.length) {
    list.innerHTML = '<div class="empty-state">No Activity / Activities files found.</div>';
    return;
  }
  list.innerHTML = filtered
    .map(
      (f) => `
      <button class="list-item ${f.path === state.activeActivityFile ? "active" : ""}" data-path="${esc(f.path)}">
        <div class="list-item-top">
          <span class="list-item-title">${esc(f.name)}</span>
          <span class="list-item-count">${fmtBytes(f.size)}</span>
        </div>
        <div class="list-item-sub">${esc(f.group)} · ${esc(f.category)}</div>
      </button>`
    )
    .join("");
  list.querySelectorAll(".list-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeActivityFile = btn.dataset.path;
      state.activityOffset = 0;
      renderActivityFileList();
      loadActivityDetail("");
    });
  });
}

async function loadActivityDetail(eventFilter) {
  if (!state.activeActivityFile) return;
  const pane = $("#activity-detail");
  pane.innerHTML = '<div class="empty-state">Loading events…</div>';
  const params = new URLSearchParams({
    path: state.activeActivityFile,
    offset: String(state.activityOffset),
    limit: "50",
    filter: eventFilter || "",
  });
  const data = await api(`/api/activity/events?${params}`);

  if (data.format === "json") {
    pane.innerHTML = `
      <div class="card">
        <h3>${esc(data.path)}</h3>
        ${data.truncated ? '<p class="muted">Truncated to first 2 MB.</p>' : ""}
        <pre class="json-view">${esc(JSON.stringify(data.data, null, 2))}</pre>
      </div>`;
    return;
  }

  const topTypes = (data.top_event_types || [])
    .map(([t, c]) => `<span class="pill" data-efilter="${esc(t)}" style="cursor:pointer">${esc(t)} (${fmtNum(c)})</span>`)
    .join("");

  pane.innerHTML = `
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
        <div>
          <h3 style="margin:0;">${esc(data.path)}</h3>
          <p class="muted">Scanned ${fmtNum(data.total_lines_scanned)} lines · ${fmtNum(data.total_matched)} matched</p>
        </div>
        <div style="display:flex;gap:8px;">
          <input id="act-filter-input" type="text" value="${esc(eventFilter || "")}" placeholder="Filter events…" />
          <button id="act-filter-btn" class="btn btn-primary" type="button">Filter</button>
        </div>
      </div>
      ${topTypes ? `<div class="pill-row" style="margin-bottom:12px;">${topTypes}</div>` : ""}
      <pre class="json-view">${esc(JSON.stringify(data.events, null, 2))}</pre>
      <div class="pagination" style="margin-top:10px;border-top:none;padding:0;">
        <button id="act-prev" class="btn btn-secondary" ${state.activityOffset <= 0 ? "disabled" : ""}>← Previous</button>
        <span class="muted">Offset ${fmtNum(state.activityOffset)} of ${fmtNum(data.total_matched)}</span>
        <button id="act-next" class="btn btn-secondary" ${state.activityOffset + 50 >= data.total_matched ? "disabled" : ""}>Next →</button>
      </div>
    </div>`;

  $("#act-filter-btn").addEventListener("click", () => {
    state.activityOffset = 0;
    loadActivityDetail($("#act-filter-input").value.trim());
  });
  $("#act-prev").addEventListener("click", () => {
    state.activityOffset = Math.max(0, state.activityOffset - 50);
    loadActivityDetail(eventFilter);
  });
  $("#act-next").addEventListener("click", () => {
    state.activityOffset += 50;
    loadActivityDetail(eventFilter);
  });
  pane.querySelectorAll("[data-efilter]").forEach((el) => {
    el.addEventListener("click", () => {
      state.activityOffset = 0;
      loadActivityDetail(el.dataset.efilter);
    });
  });
}

/* ==================== Support Tickets ==================== */

async function loadTickets() {
  const data = await api("/api/tickets");
  const tickets = data.tickets || [];
  const box = $("#tickets-content");
  if (!tickets.length) {
    box.innerHTML = '<div class="empty-state">No support tickets found in this package.</div>';
    return;
  }
  box.innerHTML = tickets
    .map(
      (t, i) => `
      <div class="card">
        <h3>${esc(t.subject || `Ticket #${t.id || i + 1}`)}</h3>
        <pre class="json-view">${esc(JSON.stringify(t, null, 2))}</pre>
      </div>`
    )
    .join("");
}

/* ==================== Raw Files ==================== */

async function loadRawFiles() {
  const data = await api("/api/files");
  state.rawFiles = data.files || [];
  renderRawFileList();
}

function renderRawFileList() {
  const q = $("#raw-file-search").value.trim().toLowerCase();
  const filtered = state.rawFiles.filter((f) => !q || f.path.toLowerCase().includes(q)).slice(0, 500);
  const list = $("#raw-file-list");
  list.innerHTML = filtered
    .map(
      (f) => `
      <button class="list-item" data-rawpath="${esc(f.path)}">
        <div class="list-item-top">
          <span class="list-item-title">${esc(f.path)}</span>
          <span class="list-item-count">${fmtBytes(f.size)}</span>
        </div>
      </button>`
    )
    .join("");
  list.querySelectorAll(".list-item").forEach((btn) => {
    btn.addEventListener("click", () => viewRawFile(btn.dataset.rawpath));
  });
}

async function viewRawFile(relpath) {
  const data = await api(`/api/file?path=${encodeURIComponent(relpath)}`);
  const pane = $("#raw-file-detail");
  if (data.is_image) {
    pane.innerHTML = `
      <div class="card">
        <h3>${esc(data.path)} (${fmtBytes(data.size)})</h3>
        <img src="/api/file/raw?path=${encodeURIComponent(relpath)}" style="max-width:100%;border-radius:8px;" />
      </div>`;
    return;
  }
  let text = data.content || "";
  if (relpath.toLowerCase().endsWith(".json") && !data.truncated) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch (_) {}
  }
  pane.innerHTML = `
    <div class="card">
      <h3>${esc(data.path)} (${fmtBytes(data.size)})</h3>
      ${data.truncated ? '<p class="muted" style="margin-bottom:8px;">Preview truncated to 500 KB.</p>' : ""}
      <pre class="json-view">${esc(text)}</pre>
    </div>`;
}

/* ==================== Event Bindings ==================== */

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

function showImportNotice(message, isError) {
  let el = $("#dm-import-notice");
  if (!el) {
    el = document.createElement("div");
    el.id = "dm-import-notice";
    $("#chat-header").appendChild(el);
  }
  el.className = `import-banner${isError ? " error" : ""}`;
  el.textContent = message;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.remove(), 6000);
}

function bindEvents() {
  $("#btn-load-pkg").addEventListener("click", () => loadPackage($("#pkg-path-input").value));
  $("#pkg-path-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") loadPackage($("#pkg-path-input").value);
  });

  $("#btn-pick-zip").addEventListener("click", async () => {
    const res = await api("/api/pick?mode=file");
    if (res.path) {
      $("#pkg-path-input").value = res.path;
      loadPackage(res.path);
    }
  });
  $("#btn-pick-folder").addEventListener("click", async () => {
    const res = await api("/api/pick?mode=folder");
    if (res.path) {
      $("#pkg-path-input").value = res.path;
      loadPackage(res.path);
    }
  });

  $("#btn-switch-pkg").addEventListener("click", () => {
    showLoaderError("");
    $("#loader-screen").classList.remove("hidden");
  });
  $("#btn-cancel-loader").addEventListener("click", () => {
    $("#loader-screen").classList.add("hidden");
  });

  // Timezone selector
  $("#tz-select").addEventListener("change", (e) => {
    updateSettingsAndRefresh({ timezone: e.target.value });
  });

  // Overview Year filter & Export report
  $("#overview-year-select").addEventListener("change", (e) => {
    loadOverviewForYear(e.target.value);
  });
  $("#btn-export-report").addEventListener("click", () => {
    const yr = state.overviewYear ? `?year=${encodeURIComponent(state.overviewYear)}` : "";
    window.location.href = `/api/stats/export${yr}`;
  });

  // Ignored words modal
  $("#btn-manage-ignored").addEventListener("click", openIgnoredModal);
  $("#ignored-modal-close").addEventListener("click", closeIgnoredModal);
  $("#ignored-modal").addEventListener("click", (e) => {
    if (e.target.id === "ignored-modal") closeIgnoredModal();
  });
  const addIgnoredFromModal = async () => {
    const inp = $("#ignored-add-input");
    const val = inp.value.trim();
    if (!val) return;
    inp.value = "";
    await updateSettingsAndRefresh({ add_ignored: val });
  };
  $("#ignored-add-btn").addEventListener("click", addIgnoredFromModal);
  $("#ignored-add-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") addIgnoredFromModal();
  });

  $$(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // Channels & Chat mode tabs
  $("#channel-search").addEventListener("input", debounce(loadChannels, 180));
  $$("#channel-kind-tabs .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$("#channel-kind-tabs .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.channelKind = btn.dataset.kind;
      loadChannels();
    });
  });
  $$("#chat-mode-tabs .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => setChatMode(btn.dataset.mode));
  });

  const reloadChat = debounce(() => {
    state.chatOffset = 0;
    loadChannelMessages();
  }, 200);
  $("#chat-filter-q").addEventListener("input", reloadChat);
  $("#chat-filter-from").addEventListener("change", reloadChat);
  $("#chat-filter-to").addEventListener("change", reloadChat);
  $("#chat-filter-att").addEventListener("change", reloadChat);
  $("#chat-order").addEventListener("change", reloadChat);

  $("#chat-prev").addEventListener("click", () => {
    state.chatOffset = Math.max(0, state.chatOffset - state.chatLimit);
    loadChannelMessages();
  });
  $("#chat-next").addEventListener("click", () => {
    state.chatOffset += state.chatLimit;
    loadChannelMessages();
  });

  // Channel Media subpane controls
  $("#ch-media-q").addEventListener(
    "input",
    debounce(() => {
      state.chMediaOffset = 0;
      loadChannelMedia();
    }, 200)
  );
  $("#ch-media-prev").addEventListener("click", () => {
    state.chMediaOffset = Math.max(0, state.chMediaOffset - state.chMediaLimit);
    loadChannelMedia();
  });
  $("#ch-media-next").addEventListener("click", () => {
    state.chMediaOffset += state.chMediaLimit;
    loadChannelMedia();
  });

  $("#btn-export-dm").addEventListener("click", () => {
    if (!state.activeChannelId) return;
    const fmt = $("#dm-export-format").value || "txt";
    window.location.href = `/api/channels/${encodeURIComponent(state.activeChannelId)}/export?format=${encodeURIComponent(fmt)}`;
  });

  $("#btn-import-dm").addEventListener("click", () => {
    if (!state.activeChannelId) return;
    $("#dm-import-file").value = "";
    $("#dm-import-file").click();
  });

  $("#dm-import-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file || !state.activeChannelId) return;
    const btn = $("#btn-import-dm");
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Importing…";
    try {
      const content = await file.text();
      const res = await api(`/api/channels/${encodeURIComponent(state.activeChannelId)}/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: file.name, content }),
      });
      await loadChannels();
      await loadChannelMessages();
      if (state.chatMode === "stats") await loadChannelStats();
      showImportNotice(
        `Merged & saved ${fmtNum(res.added)} messages from ${res.author}` +
          (res.skipped ? ` (${fmtNum(res.skipped)} duplicates skipped)` : ""),
        false
      );
    } catch (err) {
      showImportNotice(`Import failed: ${err.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  });

  $("#btn-clear-imports").addEventListener("click", async () => {
    if (!state.activeChannelId) return;
    if (!confirm("Remove all imported/merged messages from this DM?")) return;
    try {
      const res = await api(`/api/channels/${encodeURIComponent(state.activeChannelId)}/clear-imports`, {
        method: "POST",
      });
      await loadChannels();
      await loadChannelMessages();
      if (state.chatMode === "stats") await loadChannelStats();
      showImportNotice(`Cleared ${fmtNum(res.removed)} imported messages.`, false);
    } catch (err) {
      showImportNotice(`Clear failed: ${err.message}`, true);
    }
  });

  // Global search
  $("#gsearch-btn").addEventListener("click", () => {
    state.gsearchOffset = 0;
    runGlobalSearch();
  });
  $("#gsearch-q").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      state.gsearchOffset = 0;
      runGlobalSearch();
    }
  });
  $("#gsearch-prev").addEventListener("click", () => {
    state.gsearchOffset = Math.max(0, state.gsearchOffset - state.gsearchLimit);
    runGlobalSearch();
  });
  $("#gsearch-next").addEventListener("click", () => {
    state.gsearchOffset += state.gsearchLimit;
    runGlobalSearch();
  });

  // Global Media Gallery
  $("#gmedia-btn").addEventListener("click", () => {
    state.gmediaOffset = 0;
    loadGlobalMedia();
  });
  $("#gmedia-q").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      state.gmediaOffset = 0;
      loadGlobalMedia();
    }
  });
  $("#gmedia-kind").addEventListener("change", () => {
    state.gmediaOffset = 0;
    loadGlobalMedia();
  });
  $("#gmedia-from").addEventListener("change", () => {
    state.gmediaOffset = 0;
    loadGlobalMedia();
  });
  $("#gmedia-to").addEventListener("change", () => {
    state.gmediaOffset = 0;
    loadGlobalMedia();
  });
  $("#gmedia-prev").addEventListener("click", () => {
    state.gmediaOffset = Math.max(0, state.gmediaOffset - state.gmediaLimit);
    loadGlobalMedia();
  });
  $("#gmedia-next").addEventListener("click", () => {
    state.gmediaOffset += state.gmediaLimit;
    loadGlobalMedia();
  });

  // Servers, Activity, Raw files
  $("#server-search").addEventListener("input", debounce(renderServerList, 150));
  $("#activity-file-search").addEventListener("input", debounce(renderActivityFileList, 150));
  $("#raw-file-search").addEventListener("input", debounce(renderRawFileList, 150));

  // Lightbox & Esc key
  $("#lightbox-close").addEventListener("click", closeLightbox);
  $("#lightbox").addEventListener("click", (e) => {
    if (e.target.id === "lightbox") closeLightbox();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeLightbox();
      closeIgnoredModal();
    }
  });
}

init();
