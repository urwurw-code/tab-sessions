import {
  STORAGE_KEY,
  collectWindowTabs,
  getSuggestedName,
  loadState,
  normalizeState
} from "./lib/store.js";
import {
  escapeHtml,
  formatDateTime,
  icon,
  initials,
  sendMessage,
  sessionsLabel,
  tabsLabel,
  toast
} from "./lib/ui.js";

const elements = {
  name: document.getElementById("session-name"),
  save: document.getElementById("save-current"),
  count: document.getElementById("tab-count"),
  list: document.getElementById("sessions-list"),
  total: document.getElementById("session-total"),
  windowMeta: document.getElementById("window-meta"),
  openManager: document.getElementById("open-manager"),
  allSessions: document.getElementById("all-sessions")
};

let state = { sessions: [], settings: {} };
let tabCount = 0;
let saving = false;
let opening = false;

function updateSaveButton() {
  elements.save.disabled = saving || tabCount === 0;
  elements.save.innerHTML = `${icon("save", 15)}<span>${
    saving ? "Сохраняю…" : "Сохранить"
  }</span>`;
}

async function refreshTabCount() {
  try {
    const collected = await collectWindowTabs();
    tabCount = collected.tabs.length;
    elements.count.textContent = tabsLabel(tabCount);
    elements.windowMeta.textContent = `${tabsLabel(tabCount)} в этом окне`;
  } catch {
    tabCount = 0;
    elements.count.textContent = "0 вкладок";
    elements.windowMeta.textContent = "Не удалось прочитать вкладки";
  }
  updateSaveButton();
}

function sortedSessions() {
  return [...state.sessions].sort((first, second) => {
    if (first.system !== second.system) return first.system ? -1 : 1;
    return (second.updatedAt || 0) - (first.updatedAt || 0);
  });
}

function createSessionRow(session) {
  const row = document.createElement("div");
  row.className = `session-item${session.system ? " is-system" : ""}`;
  row.dataset.id = session.id;
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.title = session.system
    ? "Резервная копия вкладок перед последним переключением"
    : "Открыть сессию";

  row.innerHTML = `
    <span class="session-avatar">${
      session.system ? icon("archive", 16) : escapeHtml(initials(session.name))
    }</span>
    <span class="session-info">
      <span class="session-name"></span>
      <span class="session-meta"></span>
    </span>
    <span class="session-actions">
      <button class="icon-btn" type="button" data-action="new-window" title="Открыть в новом окне" aria-label="Открыть в новом окне">${icon(
        "window",
        15
      )}</button>
      <button class="icon-btn" type="button" data-action="edit" title="Редактировать сессию" aria-label="Редактировать сессию">${icon(
        "edit",
        15
      )}</button>
    </span>
  `;

  row.querySelector(".session-name").textContent = session.name;
  row.querySelector(".session-meta").textContent = session.system
    ? `${tabsLabel(session.tabs.length)} · обновлена ${formatDateTime(
        session.updatedAt
      )}`
    : `${tabsLabel(session.tabs.length)} · сохранена ${formatDateTime(
        session.updatedAt
      )}`;

  return row;
}

function render() {
  const sessions = sortedSessions();
  elements.total.textContent = sessionsLabel(sessions.length);

  if (!sessions.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = `
      <span class="empty-icon">${icon("layers", 20)}</span>
      <strong>Пока нет сессий</strong>
      <p>Нажмите «Сохранить», чтобы запомнить все вкладки этого окна.</p>
    `;
    elements.list.replaceChildren(empty);
    return;
  }

  elements.list.replaceChildren(...sessions.map(createSessionRow));
}

async function saveCurrentWindow() {
  if (saving) return;
  saving = true;
  updateSaveButton();

  const response = await sendMessage({
    type: "SAVE_CURRENT",
    name: elements.name.value
  });

  saving = false;

  if (!response.ok) {
    updateSaveButton();
    toast(response.error || "Не удалось сохранить сессию", "error");
    return;
  }

  state = await loadState();
  elements.name.value = getSuggestedName(state.sessions);
  render();
  await refreshTabCount();
  toast(`Сессия сохранена: ${tabsLabel(response.saved)}`, "success");
}

async function openSession(sessionId, mode) {
  if (opening) return;
  opening = true;

  const response = await sendMessage({
    type: "OPEN_SESSION",
    sessionId,
    mode
  });

  if (!response.ok) {
    opening = false;
    toast(response.error || "Не удалось открыть сессию", "error");
    return;
  }
  window.close();
}

async function openManager(sessionId) {
  if (opening) return;
  opening = true;

  const response = await sendMessage({ type: "OPEN_MANAGER", sessionId });
  if (!response.ok) {
    opening = false;
    toast(response.error || "Не удалось открыть редактор", "error");
    return;
  }
  window.close();
}

function handleListClick(event) {
  const actionButton = event.target.closest("[data-action]");
  const row = event.target.closest(".session-item");
  if (!row) return;

  if (actionButton) {
    event.stopPropagation();
    const action = actionButton.dataset.action;
    if (action === "new-window") {
      openSession(row.dataset.id, "newWindow");
    } else if (action === "edit") {
      openManager(row.dataset.id);
    }
    return;
  }

  openSession(row.dataset.id, state.settings.defaultOpenMode || "replace");
}

function handleListKeydown(event) {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.target.closest("[data-action]")) return;
  const row = event.target.closest(".session-item");
  if (!row) return;
  event.preventDefault();
  openSession(row.dataset.id, state.settings.defaultOpenMode || "replace");
}

async function init() {
  elements.openManager.innerHTML = icon("layers", 18);
  elements.save.innerHTML = `${icon("save", 15)}<span>Сохранить</span>`;

  state = await loadState();
  elements.name.value = getSuggestedName(state.sessions);
  render();
  await refreshTabCount();

  elements.save.addEventListener("click", saveCurrentWindow);
  elements.name.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      saveCurrentWindow();
    }
  });
  elements.openManager.addEventListener("click", () => openManager());
  elements.allSessions.addEventListener("click", () => openManager());
  elements.list.addEventListener("click", handleListClick);
  elements.list.addEventListener("keydown", handleListKeydown);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[STORAGE_KEY]) return;
    const next = normalizeState(changes[STORAGE_KEY].newValue);
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    render();
  });
}

init().catch((error) => {
  toast(error?.message || "Не удалось запустить расширение", "error");
});
