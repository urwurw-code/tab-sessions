import {
  BACKUP_ID,
  collectWindowTabs,
  createSession,
  getSuggestedName,
  loadState,
  mutateState,
  openableTabs,
  pickCycleSession
} from "./lib/store.js";

const MANAGER_PATH = "sessions.html";

function errorMessage(error) {
  if (!error) return "Неизвестная ошибка";
  return error.message || String(error);
}

async function resolveWindowId(windowId) {
  if (Number.isInteger(windowId)) return windowId;
  const win = await chrome.windows.getLastFocused({ populate: false });
  if (!win || !Number.isInteger(win.id)) {
    throw new Error("Не удалось определить текущее окно");
  }
  return win.id;
}

function managerUrl(sessionId) {
  const base = chrome.runtime.getURL(MANAGER_PATH);
  return sessionId ? `${base}#session=${encodeURIComponent(sessionId)}` : base;
}

async function openManager(sessionId) {
  const base = chrome.runtime.getURL(MANAGER_PATH);
  const allTabs = await chrome.tabs.query({});
  const existing = allTabs.find(
    (tab) => typeof tab.url === "string" && tab.url.startsWith(base)
  );

  if (existing) {
    await chrome.tabs.update(existing.id, {
      active: true,
      ...(sessionId ? { url: managerUrl(sessionId) } : {})
    });
    await chrome.windows.update(existing.windowId, { focused: true });
    return;
  }

  await chrome.tabs.create({ url: managerUrl(sessionId) });
}

async function saveCurrentWindow({ name, windowId } = {}) {
  const targetWindowId = await resolveWindowId(windowId);
  const collected = await collectWindowTabs(targetWindowId);

  if (!collected.tabs.length) {
    throw new Error("В текущем окне нет вкладок, которые можно сохранить");
  }

  let session = null;
  await mutateState((state) => {
    session = createSession({
      name: String(name || "").trim() || getSuggestedName(state.sessions),
      tabs: collected.tabs,
      groups: collected.groups
    });
    state.sessions.unshift(session);
  });

  return {
    session,
    saved: collected.tabs.length,
    skipped: collected.skipped
  };
}

async function saveBackup(windowId, exceptSessionId) {
  if (exceptSessionId === BACKUP_ID) return 0;

  const collected = await collectWindowTabs(windowId);
  if (!collected.tabs.length) return 0;

  await mutateState((state) => {
    const existing = state.sessions.find((session) => session.id === BACKUP_ID);
    if (existing) {
      existing.tabs = collected.tabs;
      existing.groups = collected.groups;
      existing.updatedAt = Date.now();
      existing.system = true;
    } else {
      state.sessions.push(
        createSession({
          id: BACKUP_ID,
          name: "Предыдущие вкладки",
          tabs: collected.tabs,
          groups: collected.groups,
          system: true
        })
      );
    }
  });

  return collected.tabs.length;
}

async function createTabs(windowId, tabs, startIndex) {
  const created = [];
  for (let index = 0; index < tabs.length; index += 1) {
    const source = tabs[index];
    try {
      const tab = await chrome.tabs.create({
        windowId,
        url: source.url,
        active: false,
        index: startIndex + index
      });
      created.push({ tab, source });
    } catch {
      // Некоторые URL могут быть запрещены для открытия — просто пропускаем.
    }
  }
  return created;
}

async function restoreGroups(session, created, windowId) {
  if (!chrome.tabs.group) return;

  const byGroup = new Map();
  for (const item of created) {
    if (!item.source.groupId || item.source.pinned) continue;
    if (!byGroup.has(item.source.groupId)) byGroup.set(item.source.groupId, []);
    byGroup.get(item.source.groupId).push(item.tab.id);
  }

  for (const [groupId, tabIds] of byGroup) {
    const meta = (session.groups || []).find((group) => group.id === groupId);
    try {
      const realGroupId = await chrome.tabs.group({
        tabIds,
        createProperties: { windowId }
      });
      if (meta && chrome.tabGroups) {
        await chrome.tabGroups.update(realGroupId, {
          title: meta.title || "",
          color: meta.color || "grey",
          collapsed: Boolean(meta.collapsed)
        });
      }
    } catch {
      // Группы — необязательная функция, ошибки игнорируем.
    }
  }
}

async function openSession(sessionId, mode = "replace", senderWindowId) {
  const state = await loadState();
  const session = state.sessions.find((item) => item.id === sessionId);
  if (!session) throw new Error("Сессия не найдена");

  const tabs = openableTabs(session);
  if (!tabs.length) {
    throw new Error("В этой сессии нет вкладок, которые можно открыть");
  }

  const settings = state.settings;
  let windowId;
  let created = [];

  if (mode === "newWindow") {
    const win = await chrome.windows.create({ focused: true });
    windowId = win.id;
    const initialTabs = await chrome.tabs.query({ windowId });
    const initialIds = new Set(initialTabs.map((tab) => tab.id));

    created = await createTabs(windowId, tabs, 0);

    if (!created.length) {
      try {
        await chrome.windows.remove(windowId);
      } catch {
        // ignore
      }
      throw new Error("Не удалось открыть вкладки сессии");
    }

    await Promise.allSettled(
      [...initialIds].map((tabId) => chrome.tabs.remove(tabId))
    );
  } else {
    windowId = await resolveWindowId(senderWindowId);

    if (mode === "replace" && settings.backupBeforeReplace) {
      try {
        await saveBackup(windowId, sessionId);
      } catch {
        // Резервная копия не должна мешать переключению.
      }
    }

    const existing = await chrome.tabs.query({ windowId });
    created = await createTabs(windowId, tabs, existing.length);

    if (!created.length) {
      throw new Error("Не удалось открыть вкладки сессии");
    }

    if (mode === "replace") {
      await Promise.allSettled(
        existing.map((tab) => chrome.tabs.remove(tab.id))
      );
    }
  }

  if (settings.restorePinned) {
    for (const item of created) {
      if (!item.source.pinned) continue;
      try {
        await chrome.tabs.update(item.tab.id, { pinned: true });
      } catch {
        // ignore
      }
    }
  }

  if (settings.restoreGroups) {
    await restoreGroups(session, created, windowId);
  }

  const firstTab = created[0]?.tab;
  if (firstTab) {
    try {
      await chrome.tabs.update(firstTab.id, { active: true });
    } catch {
      // ignore
    }
  }

  if (mode === "newWindow") {
    try {
      await chrome.windows.update(windowId, { focused: true });
    } catch {
      // ignore
    }
  }

  try {
    await mutateState((current) => {
      const target = current.sessions.find((item) => item.id === sessionId);
      if (target) target.lastOpenedAt = Date.now();
    });
  } catch {
    // ignore
  }

  return {
    opened: created.length,
    skipped: tabs.length - created.length,
    windowId,
    mode
  };
}

async function cycleSession(direction) {
  const state = await loadState();
  const picked = pickCycleSession(state.sessions, direction);
  if (!picked) {
    throw new Error("Нет сохранённых сессий");
  }

  await openSession(picked.session.id, "replace");
  return picked;
}

let badgeTimer = null;

async function flashBadge(text) {
  try {
    await chrome.action.setBadgeBackgroundColor({
      color: text === "!" ? "#dc2626" : "#16a34a"
    });
    await chrome.action.setBadgeText({ text });
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => {
      try {
        chrome.action.setBadgeText({ text: "" });
      } catch {
        // ignore
      }
    }, 2200);
  } catch {
    // ignore
  }
}

async function setupContextMenus() {
  try {
    await chrome.contextMenus.removeAll();
  } catch {
    // ignore
  }
  try {
    chrome.contextMenus.create({
      id: "save-window",
      title: "Сохранить вкладки окна в сессию",
      contexts: ["action"]
    });
    chrome.contextMenus.create({
      id: "open-manager",
      title: "Открыть таблицу сессий",
      contexts: ["action"]
    });
  } catch {
    // Меню могло остаться от предыдущей версии — это не критично.
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return undefined;

  const senderWindowId = sender?.tab?.windowId;

  if (message.type === "OPEN_SESSION") {
    openSession(message.sessionId, message.mode, senderWindowId)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) =>
        sendResponse({ ok: false, error: errorMessage(error) })
      );
    return true;
  }

  if (message.type === "SAVE_CURRENT") {
    saveCurrentWindow({ name: message.name, windowId: senderWindowId })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) =>
        sendResponse({ ok: false, error: errorMessage(error) })
      );
    return true;
  }

  if (message.type === "OPEN_MANAGER") {
    openManager(message.sessionId)
      .then(() => sendResponse({ ok: true }))
      .catch((error) =>
        sendResponse({ ok: false, error: errorMessage(error) })
      );
    return true;
  }

  return undefined;
});

chrome.commands.onCommand.addListener(async (command) => {
  try {
    if (command === "save-session") {
      await saveCurrentWindow({});
      await flashBadge("✓");
    } else if (command === "open-manager") {
      await openManager();
    } else if (command === "next-session") {
      const result = await cycleSession(1);
      await flashBadge(`${result.position}/${result.total}`);
    } else if (command === "prev-session") {
      const result = await cycleSession(-1);
      await flashBadge(`${result.position}/${result.total}`);
    }
  } catch {
    await flashBadge("!");
  }
});

chrome.contextMenus.onClicked.addListener(async (info) => {
  try {
    if (info.menuItemId === "save-window") {
      await saveCurrentWindow({});
      await flashBadge("✓");
    } else if (info.menuItemId === "open-manager") {
      await openManager();
    }
  } catch {
    await flashBadge("!");
  }
});

chrome.runtime.onInstalled.addListener((details) => {
  setupContextMenus();
  if (details.reason === "install") {
    openManager().catch(() => {});
  }
});
