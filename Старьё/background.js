const SESSIONS_KEY = "tab_sessions_v1";
const CURRENT_KEY = "current_session_v1";
const SYNC_ENABLED_KEY = "sync_enabled";
const CUSTOM_PREFIX = "custom-";

let currentId = null;

function uid() {
  return "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function isInternalUrl(url) {
  return /^(about|chrome|edge|chrome-extension|moz-extension):/i.test(url || "");
}

async function getSessions() {
  const res = await chrome.storage.local.get(SESSIONS_KEY);
  const sessions = res ? res[SESSIONS_KEY] : null;
  return Array.isArray(sessions) ? sessions : [];
}

async function persist(sessions) {
  await chrome.storage.local.set({ [SESSIONS_KEY]: sessions, [CURRENT_KEY]: currentId });
  try {
    const sres = await chrome.storage.local.get(SYNC_ENABLED_KEY);
    const enabled = sres ? (sres[SYNC_ENABLED_KEY] !== false) : true;
    if (enabled) {
      await chrome.storage.sync.set({ [SESSIONS_KEY]: sessions, [CURRENT_KEY]: currentId });
    }
  } catch (e) {
    // Google Drive sync недоступен (не авторизован) — хранилище local работает штатно
  }
}

async function getCurrentId() {
  const res = await chrome.storage.local.get(CURRENT_KEY);
  currentId = (res && res[CURRENT_KEY]) || null;
  return currentId;
}

async function setCurrentId(id) {
  currentId = id || null;
  await chrome.storage.local.set({ [CURRENT_KEY]: currentId });
  try {
    await chrome.storage.sync.set({ [CURRENT_KEY]: currentId });
  } catch (e) {}
}

async function ensureCurrentSession() {
  const sessions = await getSessions();
  let session = sessions.find((s) => s && s.id === currentId) || null;
  if (!session) {
    session = {
      id: uid(),
      name: "Сессия " + (sessions.length + 1),
      tabs: [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    currentId = session.id;
    await persist([...sessions, session]);
    return session;
  }
  return session;
}

async function syncSessionTabs(session) {
  const allTabs = await chrome.tabs.query({});
  const live = new Map();
  for (const t of allTabs) {
    if (!t.url || isInternalUrl(t.url)) continue;
    live.set("t" + t.id, { tabId: t.id, url: t.url, title: t.title || "" });
  }
  const tabs = [];
  const seen = new Set();
  for (const it of session.tabs || []) {
    if (it && it.key && it.key.startsWith("t")) {
      const info = live.get(it.key);
      if (!info) continue; // вкладка закрылась — убираем из сессии
      tabs.push({ key: it.key, tabId: info.tabId, url: info.url, title: info.title });
      seen.add(it.key);
    } else {
      tabs.push({
        key: it && it.key ? it.key : (CUSTOM_PREFIX + uid()),
        url: it ? it.url : "",
        title: it ? (it.title || "") : "",
        tabId: null
      });
    }
  }
  for (const [key, info] of live) {
    if (seen.has(key)) continue;
    tabs.push({ key, tabId: info.tabId, url: info.url, title: info.title });
    seen.add(key);
  }
  session.tabs = tabs;
  return session;
}

async function persistSession(session) {
  const sessions = await getSessions();
  const idx = sessions.findIndex((s) => s && s.id === session.id);
  if (idx >= 0) sessions[idx] = session;
  else sessions.push(session);
  await persist(sessions);
}

async function createSession(name) {
  const sessions = await getSessions();
  const session = {
    id: uid(),
    name: name || "Сессия " + (sessions.length + 1),
    tabs: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  currentId = session.id;
  await persist([...sessions, session]);
  const synced = await syncSessionTabs(session);
  synced.updatedAt = Date.now();
  const cur = await getSessions();
  const i = cur.findIndex((s) => s && s.id === session.id);
  if (i >= 0) cur[i] = synced;
  await persist(cur);
  return synced;
}

let refreshTimer = null;
function scheduleRefresh() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    try {
      const session = await ensureCurrentSession();
      const synced = await syncSessionTabs(session);
      synced.updatedAt = Date.now();
      const sessions = await getSessions();
      const idx = sessions.findIndex((s) => s && s.id === session.id);
      if (idx >= 0) {
        sessions[idx] = synced;
        await persist(sessions);
      }
    } catch (e) {}
  }, 700);
}

chrome.tabs.onCreated.addListener(() => scheduleRefresh());
chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    const sessions = await getSessions();
    const id = currentId || (await getCurrentId());
    const s = sessions.find((x) => x && x.id === id);
    if (!s) return;
    const before = (s.tabs || []).length;
    s.tabs = (s.tabs || []).filter(
      (it) => !(it && it.key && it.key.startsWith("t") && it.key === "t" + tabId)
    );
    if ((s.tabs || []).length !== before) {
      s.updatedAt = Date.now();
      await persist(sessions);
    }
  } catch (e) {}
});
chrome.tabs.onChanged.addListener((tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.title) scheduleRefresh();
});

async function closeTabsOfSession(session) {
  const tabs = (session && session.tabs) || [];
  for (const it of tabs) {
    if (!it || !it.key || !it.key.startsWith("t")) continue;
    const tabId = parseInt(String(it.key).slice(1), 10);
    if (isNaN(tabId)) continue;
    try {
      const tab = await chrome.tabs.get(tabId);
      await chrome.tabs.remove(tab.id);
    } catch (e) {}
  }
}

async function restoreSession(sessionId) {
  const sessions = await getSessions();
  const session = sessions.find((s) => s && s.id === sessionId);
  if (!session) return { ok: false, error: "session_not_found" };
  const existing = await chrome.tabs.query({});
  const openKeys = new Set();
  for (const t of existing) {
    if (!t.url || isInternalUrl(t.url)) continue;
    try {
      const u = new URL(t.url);
      openKeys.add(u.origin + u.pathname);
    } catch (e) {
      openKeys.add((t.url || "").split("#")[0]);
    }
  }
  for (const t of session.tabs || []) {
    if (!t || !t.url || isInternalUrl(t.url)) continue;
    const u = new URL(t.url);
    const key = u.origin + u.pathname;
    if (openKeys.has(key)) continue;
    openKeys.add(key);
    try {
      await chrome.tabs.create({ url: t.url });
    } catch (e) {}
  }
  const updated = await syncSessionTabs(session);
  updated.updatedAt = Date.now();
  const idx = sessions.findIndex((s) => s && s.id === sessionId);
  if (idx >= 0) sessions[idx] = updated;
  await persist(sessions);
  return { ok: true };
}

async function handleSwitch(id) {
  const sessions = await getSessions();
  const prevId = currentId || (await getCurrentId());
  const prev = sessions.find((s) => s && s.id === prevId);
  currentId = id;
  await chrome.storage.local.set({ [CURRENT_KEY]: id });
  try {
    await chrome.storage.sync.set({ [CURRENT_KEY]: id });
  } catch (e) {}
  if (prev && prev.id !== id) {
    await closeTabsOfSession(prev);
  }
  const session = await ensureCurrentSession();
  const updated = await syncSessionTabs(session);
  updated.updatedAt = Date.now();
  const cur = await getSessions();
  const i = cur.findIndex((s) => s && s.id === id);
  if (i >= 0) cur[i] = updated;
  await persist(cur);
  const res = await restoreSession(id);
  return res;
}

async function handleDelete(id) {
  const sessions = await getSessions();
  const remaining = sessions.filter((s) => s && s.id !== id);
  if (remaining.length) {
    await persist(remaining);
    await setCurrentId(remaining[0].id);
    return { ok: true };
  }
  await persist([]);
  await createSession("Сессия 1");
  return { ok: true };
}

async function handleDuplicate(id) {
  const sessions = await getSessions();
  const src = sessions.find((s) => s && s.id === id);
  if (!src) return { ok: false, error: "not_found" };
  const copy = {
    id: uid(),
    name: (src.name || "Сессия") + " (копия)",
    tabs: (src.tabs || []).map((t) => ({
      key: t && t.key && t.key.startsWith("t") ? t.key : (t && t.key ? t.key : (CUSTOM_PREFIX + uid())),
      tabId: t ? (t.tabId || null) : null,
      url: t ? t.url : "",
      title: t ? (t.title || "") : ""
    })),
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  currentId = copy.id;
  await persist([...sessions, copy]);
  const synced = await syncSessionTabs(copy);
  synced.updatedAt = Date.now();
  const cur = await getSessions();
  const i = cur.findIndex((s) => s && s.id === copy.id);
  if (i >= 0) cur[i] = synced;
  await persist(cur);
  return { ok: true };
}

async function handleRename(id, name) {
  const sessions = await getSessions();
  const s = sessions.find((x) => x && x.id === (id || currentId));
  if (!s) return { ok: false, error: "not_found" };
  s.name = name || s.name;
  s.updatedAt = Date.now();
  await persist(sessions);
  return { ok: true };
}

async function handleCloseTab(key) {
  const sessions = await getSessions();
  const id = currentId || (await getCurrentId());
  const s = sessions.find((x) => x && x.id === id);
  if (!s) return { ok: false, error: "not_found" };
  const before = (s.tabs || []).length;
  s.tabs = (s.tabs || []).filter((it) => it && it.key !== key);
  if ((s.tabs || []).length !== before) {
    s.updatedAt = Date.now();
    await persist(sessions);
  }
  if (key && key.startsWith("t")) {
    const tabId = parseInt(String(key).slice(1), 10);
    if (!isNaN(tabId)) {
      try {
        const tab = await chrome.tabs.get(tabId);
        await chrome.tabs.remove(tab.id);
      } catch (e) {}
    }
  }
  return { ok: true };
}

async function handleAddTab(url, title) {
  const sessions = await getSessions();
  const id = currentId || (await getCurrentId());
  const s = sessions.find((x) => x && x.id === id);
  if (!s) return { ok: false, error: "not_found" };
  s.tabs = s.tabs || [];
  s.tabs.push({ key: CUSTOM_PREFIX + uid(), url: url || "", title: title || "", tabId: null });
  s.updatedAt = Date.now();
  await persist(sessions);
  return { ok: true };
}

async function handleUpdateTab(key, url, title) {
  const sessions = await getSessions();
  const id = currentId || (await getCurrentId());
  const s = sessions.find((x) => x && x.id === id);
  const it = (s && s.tabs || []).find((t) => t && t.key === key);
  if (!it) return { ok: false, error: "not_found" };
  it.url = url || "";
  if (title !== undefined) it.title = title;
  s.updatedAt = Date.now();
  await persist(sessions);
  return { ok: true };
}

async function handleMoveTab(key, dir) {
  const sessions = await getSessions();
  const id = currentId || (await getCurrentId());
  const s = sessions.find((x) => x && x.id === id);
  if (!s) return { ok: false, error: "not_found" };
  const tabs = s.tabs || [];
  const idx = tabs.findIndex((t) => t && t.key === key);
  const to = idx + (dir < 0 ? -1 : 1);
  if (idx < 0 || to < 0 || to >= tabs.length) return { ok: true };
  const tmp = tabs[idx];
  tabs[idx] = tabs[to];
  tabs[to] = tmp;
  s.updatedAt = Date.now();
  await persist(sessions);
  return { ok: true };
}

async function handleSyncEnabled(enabled) {
  await chrome.storage.local.set({ [SYNC_ENABLED_KEY]: enabled });
  try {
    await chrome.storage.sync.set({ [SYNC_ENABLED_KEY]: enabled });
  } catch (e) {}
  return { ok: true };
}

async function getState() {
  const session = await ensureCurrentSession();
  const sessions = await getSessions();
  return { sessions: sessions, currentId: session.id, tabs: session.tabs || [] };
}

chrome.runtime.onMessage.addListener(async (msg, sender, sendResponse) => {
  let result = { ok: false, error: "unknown_action" };
  try {
    if (msg && msg.action) {
      switch (msg.action) {
        case "get-state":
          result = await getState();
          break;
        case "create-session":
          result = { ok: true };
          await createSession(msg.name || null);
          break;
        case "switch-session":
          result = await handleSwitch(msg.sessionId);
          break;
        case "delete-session":
          result = await handleDelete(msg.sessionId);
          break;
        case "duplicate-session":
          result = await handleDuplicate(msg.sessionId);
          break;
        case "rename-session":
          result = await handleRename(msg.sessionId, msg.name);
          break;
        case "restore-session":
          result = await restoreSession(msg.sessionId);
          break;
        case "close-session-tab":
          result = await handleCloseTab(msg.key);
          break;
        case "add-session-tab":
          result = await handleAddTab(msg.url, msg.title);
          break;
        case "update-session-tab":
          result = await handleUpdateTab(msg.key, msg.url, msg.title);
          break;
        case "move-session-tab":
          result = await handleMoveTab(msg.key, msg.dir);
          break;
        case "set-sync-enabled":
          result = await handleSyncEnabled(msg.enabled === true);
          break;
      }
    }
  } catch (e) {
    result = { ok: false, error: String(e) };
  }
  sendResponse(result);
  return true;
});

chrome.runtime.onStartup.addListener(() => {
  ensureCurrentSession();
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details && details.reason === "install") {
    createSession("Сессия 1");
  }
});

chrome.commands.onCommand.addListener((command) => {
  (async () => {
  const sessions = await getSessions();
  const id = currentId || (await getCurrentId());
  const idx = sessions.findIndex((s) => s && s.id === id);
  let target = null;
  if (sessions.length) {
    if (command === "session-switch-next") {
      target = sessions[(idx + 1) % sessions.length];
    } else if (command === "session-switch-prev") {
      target = sessions[(idx - 1 + sessions.length) % sessions.length];
    }
  }
    if (target) {
      await handleSwitch(target.id);
    }
  })();
});
