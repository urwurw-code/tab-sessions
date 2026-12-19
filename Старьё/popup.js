function sendMessage(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => resolve(res));
    } catch (e) {
      resolve({ ok: false, error: String(e) });
    }
  });
}

let state = { sessions: [], currentId: null, tabs: [] };
let editingKey = null;
let renameTimer = null;

function escapeHtml(s) {
  return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[c]));
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch (e) {
    return "";
  }
}

function favicon(url) {
  const h = hostOf(url);
  if (!h) return "";
  return "https://www.google.com/s2/favicons?sz=16&domain=" + h;
}

function timeAgo(ts) {
  if (!ts) return "";
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "только что";
  if (min < 60) return min + " мин назад";
  const h = Math.floor(min / 60);
  if (h < 24) return h + " ч назад";
  const d = Math.floor(h / 24);
  if (d < 30) return d + " дн назад";
  return new Date(ts).toLocaleDateString("ru-RU");
}

async function refresh() {
  const res = await sendMessage({ action: "get-state" });
  if (res && res.ok) {
    state = {
      sessions: res.sessions || [],
      currentId: res.currentId,
      tabs: res.tabs || []
    };
    render();
  }
}

function setStatus(t) {
  const el = document.getElementById("status");
  if (el) el.textContent = t || "";
}

function render() {
  const sessions = state.sessions || [];
  const current = sessions.find((s) => s && s.id === state.currentId) || null;
  renderSessions(sessions);
  const cv = document.getElementById("current-view");
  const ev = document.getElementById("empty-view");
  if (current) {
    if (cv) cv.hidden = false;
    if (ev) ev.hidden = true;
    renderCurrent(current);
  } else {
    if (cv) cv.hidden = true;
    if (ev) ev.hidden = false;
  }
}

function renderSessions(sessions) {
  const el = document.getElementById("sessions-list");
  if (!el) return;
  if (!sessions.length) {
    el.innerHTML = '<div class="empty-hint">Сессий пока нет — создайте новую.</div>';
    return;
  }
  el.innerHTML = "";
  for (const s of sessions) {
    const row = document.createElement("div");
    row.className = "session-row" + (s.id === state.currentId ? " active" : "");
    row.innerHTML =
      '<div class="session-main">' +
      '<div class="session-name">' + escapeHtml(s.name || "Сессия") + "</div>" +
      '<div class="session-meta">' + (s.tabs ? s.tabs.length : 0) + " вкладок · обновлено " + timeAgo(s.updatedAt) + "</div>" +
      "</div>" +
      '<div class="session-actions">' +
      '<button class="btn small" data-action="session-open" data-id="' + s.id + '">Открыть</button>' +
      '<button class="btn small danger" data-action="session-delete" data-id="' + s.id + '">Удалить</button>' +
      "</div>";
    el.appendChild(row);
  }
}

function renderCurrent(s) {
  const nameInput = document.getElementById("session-name");
  if (nameInput) nameInput.value = s.name || "";
  if (nameInput) {
    nameInput.oninput = () => {
      clearTimeout(renameTimer);
      renameTimer = setTimeout(() => {
        sendMessage({ action: "rename-session", sessionId: state.currentId, name: nameInput.value });
      }, 400);
    };
  }
  renderTabs(s.tabs || []);
}

function renderTabs(tabs) {
  const el = document.getElementById("tabs-list");
  if (!el) return;
  if (!tabs.length) {
    el.innerHTML = '<div class="empty-hint">В этой сессии нет вкладок</div>';
    return;
  }
  const rows = tabs.map((t) => {
    if (editingKey && t.key === editingKey) {
      const inputId = "edit-input-" + t.key;
      return (
        '<div class="tab-row editing" data-key="' + t.key + '">' +
        '<div class="tab-info">' +
        '<input class="input" id="' + inputId + '" value="' + escapeHtml(t.url) + '" spellcheck="false" />' +
        "</div>" +
        '<div class="tab-actions">' +
        '<button class="icon-btn" data-action="save-tab" data-key="' + t.key + '">Сохранить</button>' +
        '<button class="icon-btn" data-action="cancel-tab" data-key="' + t.key + '">Отмена</button>' +
        "</div>" +
        "</div>"
      );
    }
    return (
      '<div class="tab-row" data-key="' + t.key + '">' +
      '<img class="favicon" src="' + favicon(t.url) + '" onerror="this.style.visibility=\'hidden\'" />' +
      '<div class="tab-info">' +
      '<div class="tab-title">' + escapeHtml(t.title || hostOf(t.url) || t.url) + "</div>" +
      '<div class="tab-url">' + escapeHtml(t.url || "") + "</div>" +
      "</div>" +
      '<div class="tab-actions">' +
      '<button class="icon-btn" data-action="open-tab" data-key="' + t.key + '" title="Открыть">↗</button>' +
      '<button class="icon-btn" data-action="edit-tab" data-key="' + t.key + '" title="Изменить">✎</button>' +
      '<button class="icon-btn" data-action="move-up" data-key="' + t.key + '" title="Выше">↑</button>' +
      '<button class="icon-btn" data-action="move-down" data-key="' + t.key + '" title="Ниже">↓</button>' +
      '<button class="icon-btn danger" data-action="remove-tab" data-key="' + t.key + '" title="Удалить">✕</button>' +
      "</div>" +
      "</div>"
    );
  });
  el.innerHTML = rows.join("");
}

async function handleAction(action, id, key, dir) {
  switch (action) {
    case "session-open": {
      const r = await sendMessage({ action: "switch-session", sessionId: id });
      if (r && r.ok) await refresh();
      else setStatus("Ошибка: " + ((r && r.error) || "неизвестно"));
      break;
    }
    case "session-delete": {
      if (confirm("Удалить сессию \"" + (id || "") + "\"?")) {
        const r = await sendMessage({ action: "delete-session", sessionId: id });
        if (r && r.ok) await refresh();
        else setStatus("Ошибка: " + ((r && r.error) || "неизвестно"));
      }
      break;
    }
    case "restore": {
      const r = await sendMessage({ action: "restore-session", sessionId: state.currentId });
      if (r && r.ok) await refresh();
      else setStatus("Ошибка: " + ((r && r.error) || "неизвестно"));
      break;
    }
    case "duplicate": {
      const r = await sendMessage({ action: "duplicate-session", sessionId: state.currentId });
      if (r && r.ok) await refresh();
      else setStatus("Ошибка: " + ((r && r.error) || "неизвестно"));
      break;
    }
    case "delete-current": {
      if (confirm("Удалить текущую сессию?")) {
        const r = await sendMessage({ action: "delete-session", sessionId: state.currentId });
        if (r && r.ok) await refresh();
        else setStatus("Ошибка: " + ((r && r.error) || "неизвестно"));
      }
      break;
    }
    case "add-tab": {
      const input = document.getElementById("new-tab-url");
      const url = (input && input.value || "").trim();
      if (url) {
        const title = hostOf(url);
        const r = await sendMessage({ action: "add-session-tab", url: url, title: title });
        if (r && r.ok) {
          var input2 = document.getElementById("new-tab-url");
          if (input2) input2.value = "";
          await refresh();
        }
      }
      break;
    }
    case "save-tab": {
      const input = document.getElementById("edit-input-" + key);
      const url = (input && input.value || "").trim();
      const tab = (state.tabs || []).find((t) => t.key === key);
      const r = await sendMessage({ action: "update-session-tab", key: key, url: url, title: tab ? tab.title : undefined });
      if (r && r.ok) {
        editingKey = null;
        await refresh();
      }
      break;
    }
    case "cancel-tab": {
      editingKey = null;
      await refresh();
      break;
    }
    case "open-tab": {
      const tab = (state.tabs || []).find((t) => t.key === key);
      if (tab && tab.url) {
        try {
          chrome.tabs.create({ url: tab.url });
        } catch (e) {
          setStatus("Не удалось открыть вкладку");
        }
      }
      break;
    }
    case "remove-tab": {
      const r = await sendMessage({ action: "close-session-tab", key: key });
      if (r && r.ok) await refresh();
      break;
    }
    case "move-up":
    case "move-down": {
      const r = await sendMessage({ action: "move-session-tab", key: key, dir: action === "move-up" ? -1 : 1 });
      if (r && r.ok) await refresh();
      break;
    }
  }
}

document.addEventListener("click", async (e) => {
  const el = e.target && e.target.closest ? e.target.closest("[data-action]") : null;
  if (!el) return;
  const action = el.getAttribute("data-action");
  const id = el.getAttribute("data-id");
  const key = el.getAttribute("data-key");
  const dir = el.getAttribute("data-dir");
  switch (action) {
    case "session-open":
      await handleAction("session-open", id, null, null);
      break;
    case "session-delete":
      await handleAction("session-delete", id, null, null);
      break;
    case "restore":
      await handleAction("restore", null, null, null);
      break;
    case "duplicate":
      await handleAction("duplicate", null, null, null);
      break;
    case "delete-current":
      await handleAction("delete-current", null, null, null);
      break;
    case "add-tab":
      await handleAction("add-tab", null, null, null);
      break;
    case "save-tab":
      await handleAction("save-tab", null, key, null);
      break;
    case "cancel-tab":
      await handleAction("cancel-tab", null, key, null);
      break;
    case "open-tab":
      await handleAction("open-tab", null, key, null);
      break;
    case "remove-tab":
      await handleAction("remove-tab", null, key, null);
      break;
    case "move-up":
    case "move-down":
      await handleAction(action, null, key, dir);
      break;
  }
});

document.addEventListener("DOMContentLoaded", async () => {
  const btnNew = document.getElementById("btn-new");
  const btnNew2 = document.getElementById("btn-new-2");
  const btnRestore = document.getElementById("btn-restore");
  const btnDuplicate = document.getElementById("btn-duplicate");
  const btnDelete = document.getElementById("btn-delete");
  const btnAddTab = document.getElementById("btn-add-tab");
  const syncToggle = document.getElementById("sync-toggle");

  if (syncToggle) syncToggle.addEventListener("change", async () => {
    const r = await sendMessage({ action: "set-sync-enabled", enabled: syncToggle.checked });
    if (r && r.ok) {
      setStatus(syncToggle.checked ? "Синхронизация с Google Drive включена" : "Синхронизация с Google Drive отключена");
    }
  });

  if (btnNew) btnNew.addEventListener("click", async () => {
    setStatus("Создаю новую сессию…");
    const r = await sendMessage({ action: "create-session", name: null });
    if (r && r.ok) { setStatus(""); await refresh(); }
    else setStatus("Ошибка: " + ((r && r.error) || "неизвестно"));
  });

  if (btnNew2) btnNew2.addEventListener("click", async () => {
    setStatus("Создаю новую сессию…");
    const r = await sendMessage({ action: "create-session", name: null });
    if (r && r.ok) { setStatus(""); await refresh(); }
    else setStatus("Ошибка: " + ((r && r.error) || "неизвестно"));
  });

  if (btnRestore) btnRestore.addEventListener("click", async () => {
    setStatus("Восстанавливаю…");
    const r = await sendMessage({ action: "restore-session", sessionId: state.currentId });
    if (r && r.ok) { setStatus(""); await refresh(); }
    else setStatus("Ошибка: " + ((r && r.error) || "неизвестно"));
  });

  if (btnDuplicate) btnDuplicate.addEventListener("click", async () => {
    const r = await sendMessage({ action: "duplicate-session", sessionId: state.currentId });
    if (r && r.ok) await refresh();
    else setStatus("Ошибка: " + ((r && r.error) || "неизвестно"));
  });

  if (btnDelete) btnDelete.addEventListener("click", async () => {
    if (confirm("Удалить текущую сессию?")) {
      const r = await sendMessage({ action: "delete-session", sessionId: state.currentId });
      if (r && r.ok) await refresh();
      else setStatus("Ошибка: " + ((r && r.error) || "неизвестно"));
    }
  });

  if (btnAddTab) btnAddTab.addEventListener("click", async () => {
    const input = document.getElementById("new-tab-url");
    const url = (input && input.value || "").trim();
    if (url) {
      const r = await sendMessage({ action: "add-session-tab", url: url, title: hostOf(url) });
      if (r && r.ok) { if (input) input.value = ""; await refresh(); }
    }
  });

  await refresh();
});
