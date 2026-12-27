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
  activityMode: "insights",
  activityInsights: null,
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

function safeHttpUrl(url) {
  const s = String(url || "").trim();
  return /^https?:\/\//i.test(s) ? s : "";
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

function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return "—";
  const s = Math.max(0, Math.round(Number(seconds)));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS ? `${m}m ${remS}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 48) return remM ? `${h}h ${remM}m` : `${h}h`;
  return `${(s / 3600).toFixed(1)} hrs`;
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

  let src = String(text).replace(/[\uE000\uE001]/g, "");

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
      `<img class="inline-emoji" src="${esc(url)}" width="22" height="22" alt=":${esc(name)}:" title=":${esc(name)}:" loading="lazy" referrerpolicy="no-referrer" data-emoji-name="${esc(name)}" />`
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
  let data;
  try {
    data = await res.json();
  } catch (_) {
    throw new Error(`Server returned HTTP ${res.status} without valid JSON. Check that the local server is still running.`);
  }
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
  const inp = $("#pkg-path-input");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    if (inp) inp.removeAttribute("aria-invalid");
    return;
  }
  el.textContent = msg;
  el.classList.remove("hidden");
  if (inp) inp.setAttribute("aria-invalid", "true");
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
  state.activityInsights = null;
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

  // Clear stale views from any previously loaded package
  $("#chat-title").textContent = "Select a channel";
  $("#chat-meta").textContent = "Pick a DM or server channel on the left to browse messages.";
  $("#channel-header-actions").classList.add("hidden");
  $("#chat-messages").innerHTML = '<div class="empty-state">Choose a channel from the left sidebar.</div>';
  $("#chat-pagination").classList.add("hidden");
  $("#gsearch-results").innerHTML = "";
  $("#gsearch-meta").textContent = "";
  $("#gsearch-pagination").classList.add("hidden");
  $("#server-detail").innerHTML = '<div class="empty-state">Select a server to inspect its channels and audit logs.</div>';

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
    if (state.loadedTabs.has("activity") && $("#view-activity").classList.contains("active")) {
      loadActivityInsights(false);
    }
  }
}

/* ==================== Navigation ==================== */

const MORE_VIEWS = new Set(["account", "ads", "tickets", "files"]);

function setNavMoreOpen(open) {
  const menu = $("#nav-more-menu");
  const toggle = $("#nav-more-toggle");
  const caret = $("#nav-more-caret");
  if (!menu || !toggle) return;
  menu.classList.toggle("hidden", !open);
  toggle.setAttribute("aria-expanded", String(open));
  if (caret) caret.textContent = open ? "▾" : "▸";
}

function switchView(viewName) {
  $$(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === viewName));
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewName}`));
  const inMore = MORE_VIEWS.has(viewName);
  const moreToggle = $("#nav-more-toggle");
  if (moreToggle) moreToggle.classList.toggle("has-active", inMore);
  if (inMore) setNavMoreOpen(true);

  if (!state.loadedTabs.has(viewName)) {
    state.loadedTabs.add(viewName);
    if (viewName === "messages") loadChannels();
    if (viewName === "media") loadGlobalMedia();
    if (viewName === "servers") loadServers();
    if (viewName === "account") loadAccount();
    if (viewName === "ads") loadAds();
    if (viewName === "activity") {
      setActivityMode(state.activityMode || "insights");
      loadActivityFiles();
    }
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
  const sources = summary.merged_sources || [summary.source_path];
  const extraCount = sources.length - 1;
  $("#overview-source").textContent =
    extraCount > 0
      ? `${summary.source_path} (+ ${extraCount} merged package${extraCount > 1 ? "s" : ""})`
      : summary.source_path;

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

function niceYMax(maxVal) {
  if (maxVal <= 4) return Math.max(4, Math.ceil(maxVal));
  const rawStep = maxVal / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  let niceStep;
  if (norm <= 1) niceStep = 1 * mag;
  else if (norm <= 2) niceStep = 2 * mag;
  else if (norm <= 2.5) niceStep = 2.5 * mag;
  else if (norm <= 5) niceStep = 5 * mag;
  else niceStep = 10 * mag;
  return Math.ceil(maxVal / niceStep) * niceStep;
}

function fmtAxisTick(n) {
  if (n >= 1_000_000) {
    const v = n / 1_000_000;
    return `${Number.isInteger(v) ? v : v.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    const v = n / 1_000;
    return `${Number.isInteger(v) ? v : v.toFixed(1)}k`;
  }
  return String(Math.round(n));
}

function renderBarChart(container, items, labelFn, titleFn, emptyText = "No timestamped messages.") {
  if (!items || !items.length || items.every((x) => !x.value)) {
    container.innerHTML = `<div class="empty-state">${esc(emptyText)}</div>`;
    return;
  }
  const rawMax = Math.max(1, ...items.map((x) => x.value));
  const yMax = niceYMax(rawMax);
  const ticks = [yMax, yMax * 0.75, yMax * 0.5, yMax * 0.25, 0];

  // Auto-thin dense x-axis labels (e.g. 50+ months) so they never overlap
  const rawLabels = items.map((item, idx) => String(labelFn(item, idx) ?? ""));
  const nonEmptyCount = rawLabels.filter(Boolean).length;
  const maxVisibleLabels = 8;
  const autoThin = items.length > 14 && nonEmptyCount > maxVisibleLabels;
  const step = autoThin ? Math.ceil(items.length / maxVisibleLabels) : 1;
  const denseCls = items.length > 30 ? " bar-cols-dense" : "";

  const colsHtml = items
    .map((item, idx) => {
      const pct = item.value > 0 ? Math.max(2, (item.value / yMax) * 100) : 0;
      const lbl = !autoThin || idx % step === 0 ? rawLabels[idx] : "";
      return `
        <div class="bar-col" title="${esc(titleFn(item))}">
          <div class="bar-track">
            <div class="bar-fill${item.value === 0 ? " bar-fill-zero" : ""}" style="height:${pct.toFixed(2)}%"></div>
          </div>
          <div class="bar-label">${esc(lbl)}</div>
        </div>`;
    })
    .join("");

  container.innerHTML = `
    <div class="bar-chart-inner">
      <div class="bar-yaxis">
        ${ticks.map((t) => `<span>${esc(fmtAxisTick(t))}</span>`).join("")}
      </div>
      <div class="bar-plot">
        <div class="bar-gridlines">
          <span></span><span></span><span></span><span></span><span></span>
        </div>
        <div class="bar-cols${denseCls}">${colsHtml}</div>
      </div>
    </div>`;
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
        iconHtml = `<img class="emoji-pill-img" src="${esc(url)}" width="18" height="18" alt="${esc(e.label)}" loading="lazy" referrerpolicy="no-referrer" data-emoji-name="${esc(e.name)}" /> <span>${esc(e.label)}</span>`;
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
    { label: "Servers", value: fmtNum(st.total_servers), sub: st.year ? `Active in ${st.year}` : "In Servers" },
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
  $("#hourly-chart-title").textContent = `Activity by hour of day (${tzDisplayLabel()})`;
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
  state.chatMode = "chat";
  $$("#chat-mode-tabs .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === "chat"));
  $("#chat-controls-bar").classList.remove("hidden");
  $("#chat-messages").classList.remove("hidden");
  $("#channel-media-pane").classList.add("hidden");
  $("#channel-stats-pane").classList.add("hidden");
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
      <div class="card" style="margin-bottom:0;">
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

  // Fun Conversation & Two-Way DM Insights
  const ci = st.conversation_insights || {};
  const ciAuthors = ci.authors || [];
  const firstMsg = ci.first_message;
  const longestMsg = ci.longest_message;

  const milestonesHtml =
    firstMsg || longestMsg
      ? `
      <div class="insight-pair-grid">
        ${
          firstMsg
            ? `<div class="milestone-card">
                <div class="card-head-row">
                  <span class="stat-label">First Message Ever</span>
                  ${
                    firstMsg.id
                      ? `<button class="msg-jump-btn" type="button" data-ci-jump="${esc(firstMsg.id)}">Jump →</button>`
                      : ""
                  }
                </div>
                <div class="muted" style="font-size:12px;"><strong>${esc(firstMsg.author)}</strong> · ${esc(firstMsg.timestamp_local)}</div>
                <div class="milestone-snippet">${esc(firstMsg.content)}</div>
              </div>`
            : ""
        }
        ${
          longestMsg
            ? `<div class="milestone-card">
                <div class="card-head-row">
                  <span class="stat-label">Longest Message (${fmtNum(longestMsg.length)} chars)</span>
                  ${
                    longestMsg.id
                      ? `<button class="msg-jump-btn" type="button" data-ci-jump="${esc(longestMsg.id)}">Jump →</button>`
                      : ""
                  }
                </div>
                <div class="muted" style="font-size:12px;"><strong>${esc(longestMsg.author)}</strong> · ${esc(longestMsg.timestamp_local)}</div>
                <div class="milestone-snippet">${esc(longestMsg.snippet)}${longestMsg.length > 200 ? "…" : ""}</div>
              </div>`
            : ""
        }
      </div>`
      : "";

  const renderMetricTile = (title, valueFn) => `
    <div class="h2h-metric">
      <div class="h2h-metric-title">${esc(title)}</div>
      ${ciAuthors
        .map(
          (a, i) => `
        <div class="h2h-line">
          <span><span class="author-dot" style="background:${palette[i % palette.length]}"></span>${esc(a.author)}</span>
          <span class="h2h-val">${esc(valueFn(a))}</span>
        </div>`
        )
        .join("")}
    </div>`;

  let funInsightsSection = "";
  if (ci.has_two_way) {
    funInsightsSection = `
      <div class="card" style="margin-bottom:0;">
        <h3>Two-Way Conversation Insights</h3>
        <div class="h2h-grid">
          ${renderMetricTile("Conversation Starters (≥4h gap)", (a) => `${fmtNum(a.conversations_started)} (${a.conversations_started_pct}%)`)}
          ${renderMetricTile("Median Reply Time", (a) => (a.reply_samples ? fmtDuration(a.median_reply_sec) : "—"))}
          ${renderMetricTile("Average Reply Time", (a) => (a.reply_samples ? fmtDuration(a.avg_reply_sec) : "—"))}
          ${renderMetricTile("Avg Message Length", (a) => `${a.avg_words} words · ${a.avg_chars} ch`)}
          ${renderMetricTile("Double-Text Rate & Max Streak", (a) => `${a.double_text_pct}% · max ${a.max_burst}`)}
          ${renderMetricTile("Questions Asked (?)", (a) => `${fmtNum(a.questions)} (${a.question_pct}%)`)}
          ${renderMetricTile("Night Owl (00:00–05:00)", (a) => `${a.late_night_pct}%`)}
          ${renderMetricTile("ALL-CAPS Shouting", (a) => `${fmtNum(a.shouting)} msgs`)}
        </div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <h3>Signature Words &amp; Phrases by Person</h3>
        <div class="author-compare-grid">
          ${ciAuthors
            .slice(0, 4)
            .map(
              (a, i) => `
            <div class="author-compare-col">
              <h4><span class="author-dot" style="background:${palette[i % palette.length]}"></span>${esc(a.author)}</h4>
              <div class="sub-label">Top words</div>
              <div class="pill-row modal-row" data-author-words="${i}"></div>
              <div class="sub-label">Top phrases</div>
              <div class="pill-row" data-author-phrases="${i}"></div>
            </div>`
            )
            .join("")}
        </div>
      </div>`;
  } else if (ciAuthors.length === 1) {
    const a = ciAuthors[0];
    funInsightsSection = `
      <div class="card" style="margin-bottom:0;">
        <h3>Messaging Style Insights</h3>
        <div class="h2h-grid">
          <div class="h2h-metric"><div class="h2h-metric-title">Avg Message Length</div><div class="h2h-val">${a.avg_words} words · ${a.avg_chars} chars</div></div>
          <div class="h2h-metric"><div class="h2h-metric-title">Questions Asked (?)</div><div class="h2h-val">${fmtNum(a.questions)} (${a.question_pct}%)</div></div>
          <div class="h2h-metric"><div class="h2h-metric-title">Night Owl (00:00–05:00)</div><div class="h2h-val">${a.late_night_pct}%</div></div>
          <div class="h2h-metric"><div class="h2h-metric-title">ALL-CAPS Shouting</div><div class="h2h-val">${fmtNum(a.shouting)} msgs</div></div>
        </div>
      </div>
      ${
        st.channel?.is_dm
          ? `<div class="tip-banner">
              <span>Import your friend's DM export to see <strong>Two-Way Insights</strong> (reply speed, conversation starters, double-text rate, and side-by-side signature phrases).</span>
              <button class="btn btn-primary btn-sm" type="button" id="btn-stats-import-dm">Import / Merge</button>
            </div>`
          : ""
      }`;
  }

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
    ${milestonesHtml}
    ${authorSection}
    ${funInsightsSection}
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

  pane.querySelectorAll("[data-ci-jump]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToMessage(state.activeChannelId, btn.dataset.ciJump));
  });
  const tipImportBtn = pane.querySelector("#btn-stats-import-dm");
  if (tipImportBtn) {
    tipImportBtn.addEventListener("click", () => $("#btn-import-dm").click());
  }
  if (ci.has_two_way) {
    ciAuthors.slice(0, 4).forEach((a, i) => {
      const wBox = pane.querySelector(`[data-author-words="${i}"]`);
      const pBox = pane.querySelector(`[data-author-phrases="${i}"]`);
      if (wBox) renderWordOrPhrasePills(wBox, a.top_words, false);
      if (pBox) renderWordOrPhrasePills(pBox, a.top_phrases, false);
    });
  }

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
  const safeUrl = safeHttpUrl(item.url);
  if (!safeUrl) return "";
  let previewHtml = "";
  if (item.media_type === "image" || (item.media_type === "gif" && !item.needs_unfurl)) {
    previewHtml = `
      <div class="media-item">
        <img class="media-img" src="${esc(safeUrl)}" alt="${esc(item.filename)}" loading="lazy" referrerpolicy="no-referrer" data-lightbox="${esc(safeUrl)}" data-fallback-name="${esc(item.filename)}" />
      </div>`;
  } else if (item.media_type === "gif" && item.needs_unfurl) {
    previewHtml = `
      <div class="media-item gif-unfurl" data-unfurl-url="${esc(safeUrl)}">
        <div class="gif-placeholder">Loading GIF…</div>
      </div>`;
  } else if (item.media_type === "video") {
    previewHtml = `<video class="media-video" src="${esc(safeUrl)}" controls preload="metadata" referrerpolicy="no-referrer"></video>`;
  } else if (item.media_type === "audio") {
    previewHtml = `
      <div class="gallery-preview-icon">
        <span class="pill">AUDIO</span>
        <audio class="media-audio" src="${esc(safeUrl)}" controls preload="metadata" style="max-width:210px;"></audio>
      </div>`;
  } else {
    const tag = item.media_type === "file" ? "FILE" : "LINK";
    previewHtml = `
      <a class="gallery-preview-icon" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">
        <span class="pill">${tag}</span>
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
        <a class="gallery-title" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer" title="${esc(safeUrl)}">${esc(item.filename || item.domain || safeUrl)}</a>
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
  const safeUrl = safeHttpUrl(url);
  if (!safeUrl) return `<span class="att-link">${esc(url)}</span>`;
  const { pathname, filename } = getUrlPathAndName(safeUrl);
  if (IMAGE_EXTS.test(pathname)) {
    return `
      <div class="media-item">
        <img class="media-img" src="${esc(safeUrl)}" alt="${esc(filename)}" loading="lazy" referrerpolicy="no-referrer" data-lightbox="${esc(safeUrl)}" data-fallback-name="${esc(filename)}" />
        <a class="media-caption" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(filename)}</a>
      </div>`;
  }
  if (VIDEO_EXTS.test(pathname)) {
    return `
      <div class="media-item">
        <video class="media-video" src="${esc(safeUrl)}" controls preload="metadata" referrerpolicy="no-referrer"></video>
        <a class="media-caption" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(filename)}</a>
      </div>`;
  }
  if (AUDIO_EXTS.test(pathname)) {
    return `
      <div class="media-item">
        <audio class="media-audio" src="${esc(safeUrl)}" controls preload="metadata"></audio>
        <a class="media-caption" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(filename)}</a>
      </div>`;
  }
  return `<a class="att-link" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(filename)}</a>`;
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
            <div class="gif-placeholder">Loading GIF…</div>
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
            <span><strong>${esc(name)}</strong> could not be loaded${isDiscordCdn ? " (Discord CDN links expire after ~24h)" : ""}.</span>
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

  const mediaUrl = safeHttpUrl(data.media_url);
  if (!data.ok || !mediaUrl) {
    el.innerHTML = `<a class="att-link" href="${esc(safeHttpUrl(url) || "#")}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`;
    return;
  }

  if (data.media_type === "video") {
    el.innerHTML = `
      <video class="media-video" src="${esc(mediaUrl)}" autoplay loop muted playsinline controls referrerpolicy="no-referrer"></video>
      <a class="media-caption" href="${esc(safeHttpUrl(url) || "#")}" target="_blank" rel="noopener noreferrer">GIF ↗</a>`;
  } else {
    el.innerHTML = `
      <img class="media-img" src="${esc(mediaUrl)}" alt="GIF" loading="lazy" referrerpolicy="no-referrer" data-lightbox="${esc(mediaUrl)}" data-fallback-name="GIF" />
      <a class="media-caption" href="${esc(safeHttpUrl(url) || "#")}" target="_blank" rel="noopener noreferrer">GIF ↗</a>`;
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
    box.innerHTML = '<div class="empty-state">No account data found in this package.</div>';
    return;
  }

  const avatarHtml = data.has_avatar
    ? `<img class="profile-avatar" src="/api/avatar?t=${Date.now()}" width="72" height="72" alt="Avatar" />`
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
            <h3>Connected accounts (${connections.length})</h3>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>Platform</th><th>Name</th><th>ID</th></tr></thead>
                <tbody>
                  ${connections.map((c) => `<tr><td>${esc(c.type)}</td><td>${esc(c.name)}</td><td><code>${esc(c.id)}</code></td></tr>`).join("")}
                </tbody>
              </table>
            </div>
          </div>`
        : ""
    }

    ${
      relationships.length
        ? `<div class="card">
            <h3>Relationships (${relationships.length})</h3>
            <div class="table-wrap">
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
            </div>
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
    box.innerHTML = '<div class="empty-state">No ads data found in this package.</div>';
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

/* ==================== Activity Insights & Raw Logs ==================== */

function setActivityMode(mode) {
  state.activityMode = mode;
  $$("#activity-mode-tabs .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.actmode === mode));
  $("#activity-insights-pane").classList.toggle("hidden", mode !== "insights");
  $("#activity-raw-pane").classList.toggle("hidden", mode !== "raw");
  if (mode === "insights") {
    loadActivityInsights(false);
  }
}

async function loadActivityInsights() {
  const pane = $("#activity-insights-pane");
  pane.innerHTML = `<div class="empty-state"><div class="spinner" style="margin:0 auto 12px;"></div>Scanning full Activity archive (cached after first run)…</div>`;
  try {
    const data = await api("/api/activity/insights");
    state.activityInsights = data;
    renderActivityInsights(pane, data);
  } catch (err) {
    pane.innerHTML = `<div class="empty-state">Failed to analyze activity logs: ${esc(err.message)}</div>`;
  }
}

function renderRankBars(pairs, emptyText) {
  if (!pairs || !pairs.length) return `<div class="muted">${esc(emptyText)}</div>`;
  const mx = Math.max(1, ...pairs.map((p) => p[1]));
  return pairs
    .map(([label, cnt]) => {
      const pct = Math.max(2, Math.round((cnt / mx) * 100));
      return `
        <div class="rank-row" style="cursor:default;">
          <div class="rank-name">${esc(label)}</div>
          <div class="rank-bar-wrap"><div class="rank-bar" style="width:${pct}%"></div></div>
          <div class="rank-count">${fmtNum(cnt)}</div>
        </div>`;
    })
    .join("");
}

function renderActivityInsights(pane, data) {
  if (!data.has_activity_files || !data.total_events_scanned) {
    pane.innerHTML =
      '<div class="empty-state">No Activity NDJSON analytics logs found in this package.</div>';
    return;
  }

  const s = data.summary || {};
  const timingText = data.cached
    ? " · cached"
    : typeof data.elapsed_ms === "number"
      ? ` · ${(data.elapsed_ms / 1000).toFixed(1)}s`
      : "";
  $("#activity-subtitle").textContent =
    `Scanned ${fmtNum(data.total_events_scanned)} events across ${fmtNum(data.files_scanned)} log file${data.files_scanned === 1 ? "" : "s"}${timingText}.`;

  const voiceSub = s.timed_voice_sessions
    ? `${fmtDuration(s.total_voice_seconds)} tracked · longest ${fmtDuration(s.longest_voice_seconds)}`
    : `${fmtNum(s.voice_leaves)} disconnects logged`;

  const cards = [
    { label: "Events Scanned", value: fmtNum(data.total_events_scanned), sub: `${fmtNum(data.files_scanned)} / ${fmtNum(data.files_total)} files` },
    { label: "App Opens", value: fmtNum(s.app_opens), sub: `${fmtNum(s.logins)} logins recorded` },
    { label: "Voice Joins", value: fmtNum(s.voice_joins), sub: voiceSub },
    { label: "Streams Started", value: fmtNum(s.streams_started), sub: "Go Live / screen shares" },
    { label: "Reactions Added", value: fmtNum(s.reactions_added), sub: "Emoji reactions logged" },
    { label: "Servers Joined / Left", value: `${fmtNum(s.servers_joined)} / ${fmtNum(s.servers_left)}`, sub: "Guild membership events" },
  ];

  const reactedHtml = (data.top_reacted_emojis || []).length
    ? data.top_reacted_emojis
        .map(([em, c]) => `<span class="pill">${esc(em)} <span class="muted">(${fmtNum(c)})</span></span>`)
        .join("")
    : '<span class="muted">No reaction emoji names logged.</span>';

  const eventsHtml = (data.top_event_types || []).length
    ? data.top_event_types
        .map(
          ([et, c]) => `
          <span class="pill pill-interactive">
            <button class="pill-btn" data-inspect-event="${esc(et)}" type="button" title="Inspect &quot;${esc(et)}&quot; in Raw Logs">
              <span>${esc(et)}</span> <span class="muted">(${fmtNum(c)})</span>
            </button>
          </span>`
        )
        .join("")
    : '<span class="muted">No events.</span>';

  pane.innerHTML = `
    <div class="stats-grid">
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

    <div class="charts-grid">
      <div class="card">
        <h3>Most played games &amp; activities</h3>
        <div class="rank-list">${renderRankBars(data.top_games, "No game launch events found in these logs.")}</div>
      </div>
      <div class="card">
        <h3>Platforms &amp; operating systems</h3>
        <div class="sub-label">Clients</div>
        <div class="rank-list modal-row">${renderRankBars(data.client_breakdown, "No client breakdown recorded.")}</div>
        <div class="sub-label">Operating systems</div>
        <div class="rank-list">${renderRankBars(data.os_breakdown, "No OS breakdown recorded.")}</div>
      </div>
    </div>

    <div class="charts-grid">
      <div class="card">
        <h3>Telemetry activity over time (monthly)</h3>
        <div id="act-chart-monthly" class="bar-chart horizontal-scroll"></div>
      </div>
      <div class="card">
        <h3>Telemetry activity by hour (${esc(tzDisplayLabel())})</h3>
        <div id="act-chart-hourly" class="bar-chart"></div>
      </div>
    </div>

    <div class="card">
      <h3>Telemetry activity by day of week</h3>
      <div id="act-chart-weekday" class="bar-chart bar-chart-compact"></div>
    </div>

    <div class="charts-grid">
      <div class="card">
        <h3>Top reacted emojis</h3>
        <div class="pill-row">${reactedHtml}</div>
      </div>
      <div class="card">
        <h3 class="card-title-flush">Top event types</h3>
        <p class="muted card-hint card-hint-spaced">Click an event type to inspect matching entries in Raw Logs.</p>
        <div class="pill-row">${eventsHtml}</div>
      </div>
    </div>`;

  renderBarChart(
    pane.querySelector("#act-chart-monthly"),
    (data.by_month || []).map(([ym, cnt]) => ({ key: ym, value: cnt })),
    (it) => it.key.slice(2),
    (it) => `${it.key}: ${fmtNum(it.value)} events`,
    "No timestamped events."
  );
  renderBarChart(
    pane.querySelector("#act-chart-hourly"),
    (data.by_hour || []).map((cnt, hr) => ({ key: hr, value: cnt })),
    (it) => (it.key % 3 === 0 ? String(it.key).padStart(2, "0") : ""),
    (it) => `${String(it.key).padStart(2, "0")}:00 — ${fmtNum(it.value)} events`,
    "No timestamped events."
  );
  const wdNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  renderBarChart(
    pane.querySelector("#act-chart-weekday"),
    (data.by_weekday || []).map((cnt, idx) => ({ key: wdNames[idx], value: cnt })),
    (it) => it.key,
    (it) => `${it.key}: ${fmtNum(it.value)} events`,
    "No timestamped events."
  );

  pane.querySelectorAll("[data-inspect-event]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const et = btn.dataset.inspectEvent;
      setActivityMode("raw");
      if (!state.activityFiles.length) await loadActivityFiles();
      const target =
        state.activityFiles.find((f) => f.category === "analytics") || state.activityFiles[0];
      if (target) {
        state.activeActivityFile = target.path;
        state.activityOffset = 0;
        renderActivityFileList();
        loadActivityDetail(et);
      }
    });
  });
}

/* ==================== Multi-Package Merge Modal ==================== */

function openMergeModal() {
  $("#merge-error").classList.add("hidden");
  $("#merge-success").classList.add("hidden");
  $("#merge-path-input").value = "";
  renderMergeModalLists();
  $("#merge-modal").classList.remove("hidden");
}

function closeMergeModal() {
  $("#merge-modal").classList.add("hidden");
}

function renderMergeModalLists() {
  const sources = state.summary?.merged_sources || (state.summary?.source_path ? [state.summary.source_path] : []);
  $("#merge-sources-list").innerHTML = sources
    .map(
      (p, i) => `
      <div class="suggestion-item" style="cursor:default;">
        <span>${esc(p)}</span>
        <span class="pill ${i === 0 ? "pill-accent" : ""}">${i === 0 ? "Primary" : "Merged"}</span>
      </div>`
    )
    .join("");

  const lowerLoaded = new Set(sources.map((s) => s.toLowerCase()));
  const others = (state.recentPackages || []).filter(
    (r) => r.exists && !lowerLoaded.has(r.path.toLowerCase())
  );
  const box = $("#merge-recents-box");
  const list = $("#merge-recents-list");
  if (!others.length) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  list.innerHTML = others
    .map(
      (r) => `
      <button class="suggestion-item" data-merge-path="${esc(r.path)}" type="button">
        <span>${esc(r.path)}</span>
        <span class="pill pill-accent">Merge</span>
      </button>`
    )
    .join("");
  list.querySelectorAll("[data-merge-path]").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("#merge-path-input").value = btn.dataset.mergePath;
      submitMergePackage(btn.dataset.mergePath);
    });
  });
}

async function submitMergePackage(path) {
  const target = (path || "").trim();
  const errEl = $("#merge-error");
  const okEl = $("#merge-success");
  const inpEl = $("#merge-path-input");
  errEl.classList.add("hidden");
  okEl.classList.add("hidden");
  if (inpEl) inpEl.removeAttribute("aria-invalid");
  if (!target) {
    errEl.textContent = "Enter or browse to a package.zip or extracted folder to merge.";
    errEl.classList.remove("hidden");
    if (inpEl) inpEl.setAttribute("aria-invalid", "true");
    return;
  }
  $("#merge-progress").classList.remove("hidden");
  $("#btn-merge-submit").disabled = true;
  try {
    const res = await api("/api/merge-package", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: target }),
    });
    if (res.settings) applySettingsToUI(res.settings);
    if (res.recent_packages) {
      state.recentPackages = res.recent_packages;
      renderRecentPackages(state.recentPackages);
    }
    if (res.summary) {
      state.summary = res.summary;
      state.mentionUsers = res.summary.mention_users || {};
      state.mentionChannels = res.summary.mention_channels || {};
      state.loadedTabs.clear();
      $("#badge-channels").textContent = fmtNum(res.summary.counts.channels);
      $("#badge-servers").textContent = fmtNum(res.summary.counts.servers);
      if (state.overviewYear) {
        await loadOverviewForYear(state.overviewYear);
      } else {
        renderOverview(res.summary);
      }
      if ($("#view-messages").classList.contains("active")) {
        await loadChannels();
        if (state.activeChannelId) await loadChannelMessages();
      }
      if ($("#view-servers").classList.contains("active")) {
        await loadServers();
      }
    }
    okEl.textContent =
      `Merged package: added ${fmtNum(res.added_messages)} new messages, ${fmtNum(res.added_channels)} new channels, and ${fmtNum(res.added_servers)} new servers` +
      (res.skipped_messages ? ` (${fmtNum(res.skipped_messages)} duplicates skipped).` : ".");
    okEl.classList.remove("hidden");
    $("#merge-path-input").value = "";
    renderMergeModalLists();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  } finally {
    $("#merge-progress").classList.add("hidden");
    $("#btn-merge-submit").disabled = false;
  }
}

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

  $("#btn-merge-pkg").addEventListener("click", openMergeModal);
  $("#merge-modal-close").addEventListener("click", closeMergeModal);
  $("#merge-modal").addEventListener("click", (e) => {
    if (e.target.id === "merge-modal") closeMergeModal();
  });
  $("#btn-merge-submit").addEventListener("click", () => submitMergePackage($("#merge-path-input").value));
  $("#merge-path-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitMergePackage($("#merge-path-input").value);
  });
  $("#btn-merge-pick-zip").addEventListener("click", async () => {
    const res = await api("/api/pick?mode=file");
    if (res.path) $("#merge-path-input").value = res.path;
  });
  $("#btn-merge-pick-folder").addEventListener("click", async () => {
    const res = await api("/api/pick?mode=folder");
    if (res.path) $("#merge-path-input").value = res.path;
  });

  $$("#activity-mode-tabs .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => setActivityMode(btn.dataset.actmode));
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
  $("#nav-more-toggle").addEventListener("click", () => {
    const isClosed = $("#nav-more-menu").classList.contains("hidden");
    setNavMoreOpen(isClosed);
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
      closeMergeModal();
    }
  });
}

init();
