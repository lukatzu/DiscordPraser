/* Discord Data Package Explorer Frontend */

const state = {
  summary: null,
  channels: [],
  channelKind: "all",
  activeChannelId: null,
  chatOffset: 0,
  chatLimit: 100,
  chatTotal: 0,
  gsearchOffset: 0,
  gsearchLimit: 50,
  gsearchTotal: 0,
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

function linkifyAndHighlight(text, query) {
  let safe = esc(text || "");
  safe = safe.replace(
    /(https?:\/\/[^\s<]+)/g,
    '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
  );
  if (query && query.trim()) {
    const escapedQ = query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    try {
      const re = new RegExp(`(${escapedQ})`, "gi");
      safe = safe.replace(re, "<mark>$1</mark>");
    } catch (_) {}
  }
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

/* ==================== Loader ==================== */

async function init() {
  bindEvents();
  try {
    const status = await api("/api/status");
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
  state.loadedTabs.clear();
  state.activeChannelId = null;
  state.activeServerId = null;
  state.activeActivityFile = null;

  $("#loader-screen").classList.add("hidden");
  $("#btn-cancel-loader").classList.remove("hidden");
  $("#app").classList.remove("hidden");

  // Nav header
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

/* ==================== Navigation ==================== */

function switchView(viewName) {
  $$(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === viewName));
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewName}`));

  if (!state.loadedTabs.has(viewName)) {
    state.loadedTabs.add(viewName);
    if (viewName === "messages") loadChannels();
    if (viewName === "servers") loadServers();
    if (viewName === "account") loadAccount();
    if (viewName === "ads") loadAds();
    if (viewName === "activity") loadActivityFiles();
    if (viewName === "tickets") loadTickets();
    if (viewName === "files") loadRawFiles();
  }
}

/* ==================== Overview ==================== */

function renderOverview(summary) {
  const st = summary.stats;
  $("#overview-source").textContent = summary.source_path;

  const sectionEntries = Object.entries(summary.sections || {});
  $("#overview-sections").innerHTML = sectionEntries
    .map(([key, folder]) => `<span class="pill pill-accent">${esc(folder)} (${esc(key)})</span>`)
    .join("");

  const cards = [
    { label: "Total Messages", value: fmtNum(st.total_messages), sub: `${fmtNum(st.dm_messages)} DMs · ${fmtNum(st.server_messages)} Servers` },
    { label: "Channels", value: fmtNum(st.total_channels), sub: "With exported messages" },
    { label: "Servers", value: fmtNum(st.total_servers), sub: "In Palvelimet / Servers" },
    { label: "Attachments", value: fmtNum(st.total_attachments), sub: "Links & uploaded files" },
    { label: "Words Written", value: fmtNum(st.total_words), sub: "Across all messages" },
    {
      label: "Date Range",
      value: st.earliest_message ? st.earliest_message.slice(0, 10) : "—",
      sub: st.latest_message ? `to ${st.latest_message.slice(0, 10)}` : "No messages",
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

  // Monthly chart
  const byMonth = st.by_month || [];
  const maxMonth = Math.max(1, ...byMonth.map((x) => x[1]));
  $("#chart-monthly").innerHTML = byMonth.length
    ? byMonth
        .map(([ym, cnt]) => {
          const pct = Math.max(2, Math.round((cnt / maxMonth) * 100));
          return `
            <div class="bar-col" title="${esc(ym)}: ${fmtNum(cnt)} messages">
              <div class="bar-fill" style="height:${pct}%"></div>
              <div class="bar-label">${esc(ym.slice(2))}</div>
            </div>`;
        })
        .join("")
    : '<div class="empty-state">No timestamped messages.</div>';

  // Hourly chart
  const byHour = st.by_hour || [];
  const maxHour = Math.max(1, ...byHour);
  $("#chart-hourly").innerHTML = byHour
    .map((cnt, hr) => {
      const pct = Math.max(2, Math.round((cnt / maxHour) * 100));
      return `
        <div class="bar-col" title="${String(hr).padStart(2, "0")}:00 — ${fmtNum(cnt)} messages">
          <div class="bar-fill" style="height:${pct}%"></div>
          <div class="bar-label">${hr % 3 === 0 ? String(hr).padStart(2, "0") : ""}</div>
        </div>`;
    })
    .join("");

  // Top channels
  const topCh = st.top_channels || [];
  const maxCh = Math.max(1, ...(topCh.map((c) => c.message_count)));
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
  const maxSrv = Math.max(1, ...(topSrv.map((s) => s.message_count)));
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

  // Top words
  const words = st.top_words || [];
  $("#top-words-cloud").innerHTML = words.length
    ? words.map(([w, cnt]) => `<span class="pill">${esc(w)} <span class="muted">(${fmtNum(cnt)})</span></span>`).join("")
    : '<span class="muted">No word statistics available.</span>';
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
      const sub = c.guild_name || c.type;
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

async function selectChannel(cid) {
  state.activeChannelId = cid;
  state.chatOffset = 0;
  renderChannelList();
  await loadChannelMessages();
}

async function jumpToChannel(cid) {
  switchView("messages");
  if (!state.channels.length) await loadChannels();
  await selectChannel(cid);
}

async function loadChannelMessages() {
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

  const data = await api(`/api/channels/${encodeURIComponent(state.activeChannelId)}/messages?${params}`);
  const ch = data.channel;
  state.chatTotal = data.total;

  const prefix = ch.is_dm ? "@" : "#";
  $("#chat-title").textContent = `${prefix}${ch.name}`;
  const parts = [
    ch.guild_name ? `Server: ${ch.guild_name}` : ch.type,
    `${fmtNum(data.total)} messages`,
    `ID: ${ch.id}`,
  ];
  $("#chat-meta").textContent = parts.join(" · ");
  $("#dm-export-controls").classList.toggle("hidden", !ch.is_dm);

  const box = $("#chat-messages");
  if (!data.messages.length) {
    box.innerHTML = '<div class="empty-state">No messages match the current filters.</div>';
  } else {
    const authorName =
      (state.summary?.user?.global_name || state.summary?.user?.username || "You");
    box.innerHTML = data.messages
      .map((m) => renderMessageCard(m, authorName, q, false))
      .join("");
    hydrateMediaIn(box);
    box.scrollTop = 0;
  }

  const pag = $("#chat-pagination");
  if (state.chatTotal > state.chatLimit) {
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
  const chTag = showChannelTag
    ? `<span class="msg-channel-tag" data-jump-channel="${esc(m.channel_id)}">${m.is_dm ? "@" : "#"}${esc(m.channel_name)}${m.guild_name ? " · " + esc(m.guild_name) : ""}</span>`
    : "";

  const mediaHtml = buildMediaHtml(m);

  return `
    <div class="msg-card${importedCls}">
      <div class="msg-head">
        <span class="msg-author">${esc(authorName)}</span>
        <span class="msg-time">${esc(m.timestamp)}</span>
        ${chTag}
        <span class="msg-id">${esc(m.id)}</span>
      </div>
      ${m.content ? `<div class="msg-body">${linkifyAndHighlight(m.content, highlightQuery)}</div>` : '<div class="muted">(no text content)</div>'}
      ${mediaHtml ? `<div class="msg-attachments">${mediaHtml}</div>` : ""}
    </div>`;
}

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

  // 1. Explicit attachments
  for (const url of m.attachments || []) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    parts.push(renderDirectMedia(url));
  }

  // 2. Embedded media & GIF links inside message content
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
  // Handle broken/expired images gracefully + click-to-lightbox
  container.querySelectorAll("img.media-img").forEach((img) => {
    img.addEventListener("click", () => openLightbox(img.dataset.lightbox || img.src));
    img.addEventListener("error", () => {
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
    }, { once: true });
  });

  // Lazy-unfurl Tenor / Giphy / Imgur GIFs when scrolled into view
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
    box.querySelectorAll("[data-jump-channel]").forEach((el) => {
      el.addEventListener("click", () => jumpToChannel(el.dataset.jumpChannel));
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

  $$(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // Channels
  $("#channel-search").addEventListener("input", debounce(loadChannels, 180));
  $$("#channel-kind-tabs .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$("#channel-kind-tabs .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.channelKind = btn.dataset.kind;
      loadChannels();
    });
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
      showImportNotice(
        `Merged ${fmtNum(res.added)} messages from ${res.author}` +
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

  // Servers, Activity, Raw files
  $("#server-search").addEventListener("input", debounce(renderServerList, 150));
  $("#activity-file-search").addEventListener("input", debounce(renderActivityFileList, 150));
  $("#raw-file-search").addEventListener("input", debounce(renderRawFileList, 150));

  // Lightbox
  $("#lightbox-close").addEventListener("click", closeLightbox);
  $("#lightbox").addEventListener("click", (e) => {
    if (e.target.id === "lightbox") closeLightbox();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeLightbox();
  });
}

init();
