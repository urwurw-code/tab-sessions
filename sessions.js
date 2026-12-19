import {
  STORAGE_KEY,
  collectWindowTabs,
  duplicateSessionData,
  exportPayload,
  getSuggestedName,
  isOpenableUrl,
  loadState,
  mergeLocalChanges,
  normalizeState,
  normalizeUrlInput,
  parseImport,
  saveState,
  withStateLock
} from "./lib/store.js";
import {
  faviconMarkup,
  formatDateTime,
  hostOf,
  icon,
  isEditableTarget,
  sendMessage,
  sessionsLabel,
  tabsLabel,
  toast,
  wireFavicons
} from "./lib/ui.js";

const elements = {
  list: document.getElementById("session-list"),
  count: document.getElementById("session-count"),
  detail: document.getElementById("detail"),
  search: document.getElementById("search"),
  newSession: document.getElementById("new-session"),
  openSettings: document.getElementById("open-settings"),
  settingsDialog: document.getElementById("settings-dialog"),
  closeSettings: document.getElementById("close-settings"),
  settingsDone: document.getElementById("settings-done"),
  settingMode: document.getElementById("setting-mode"),
  settingPinned: document.getElementById("setting-pinned"),
  settingPinNew: document.getElementById("setting-pin-new"),
  settingGroups: document.getElementById("setting-groups"),
  settingBackup: document.getElementById("setting-backup"),
  storageInfo: document.getElementById("storage-info"),
  storageDetail: document.getElementById("storage-detail"),
  exportAll: document.getElementById("export-all"),
  exportButton: document.getElementById("export-button"),
  importButton: document.getElementById("import-button"),
  importFile: document.getElementById("import-file"),
  deleteAll: document.getElementById("delete-all")
};

let state = { sessions: [], settings: {} };
// Последняя версия, которая точно лежит в chrome.storage.local.
// Нужна, чтобы отличать локальные несохранённые правки от внешних изменений.
let syncedState = { sessions: [], settings: {} };
let localSaveInFlight = false;
let selectedId = null;
let searchQuery = "";
let saveTimer = null;
let saveChain = Promise.resolve();
let saveStatusKind = "saved";

function cloneState(value) {
  return JSON.parse(JSON.stringify(value));
}

function hasLocalChanges() {
  return JSON.stringify(state) !== JSON.stringify(syncedState);
}

function currentSession() {
  return state.sessions.find((session) => session.id === selectedId) || null;
}

function runAction(promise) {
  promise.catch((error) => {
    toast(error?.message || "Не удалось выполнить действие", "error");
  });
}

function sortedSessions() {
  return [...state.sessions].sort((first, second) => {
    if (first.system !== second.system) return first.system ? -1 : 1;
    return (second.updatedAt || 0) - (first.updatedAt || 0);
  });
}

function sessionMatches(session) {
  if (!searchQuery) return true;
  const query = searchQuery.toLowerCase();
  if ((session.name || "").toLowerCase().includes(query)) return true;
  return (session.tabs || []).some(
    (tab) =>
      (tab.title || "").toLowerCase().includes(query) ||
      (tab.url || "").toLowerCase().includes(query)
  );
}

function visibleSessions() {
  return sortedSessions().filter(sessionMatches);
}

function sessionScore(session) {
  return Math.max(session.lastOpenedAt || 0, session.updatedAt || 0);
}

function defaultSessionId() {
  const normal = state.sessions
    .filter((session) => !session.system)
    .sort((first, second) => sessionScore(second) - sessionScore(first));
  return (normal[0] || sortedSessions()[0])?.id || null;
}

function updateHash() {
  const hash = selectedId
    ? `#session=${encodeURIComponent(selectedId)}`
    : "";
  history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
}

function readHashSession() {
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  return params.get("session");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
}

function updateStorageInfo() {
  const bytes = new Blob([JSON.stringify(state)]).size;
  elements.storageInfo.textContent = `${sessionsLabel(
    state.sessions.length
  )} · ${formatBytes(bytes)}`;
  elements.storageDetail.textContent = `${sessionsLabel(
    state.sessions.length
  )} · ${formatBytes(bytes)} в chrome.storage.local.`;
}

function setSaveStatus(kind) {
  saveStatusKind = kind;
  const element = document.getElementById("save-status");
  if (!element) return;
  element.className = `save-status${kind === "saving" ? " is-saving" : ""}${
    kind === "error" ? " is-error" : ""
  }`;
  element.innerHTML =
    kind === "saving"
      ? `${icon("refresh", 13)} Сохранение…`
      : kind === "error"
        ? `${icon("info", 13)} Ошибка сохранения`
        : `${icon("check", 13)} Сохранено`;
}

function createSessionRow(session) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = `session-row${session.id === selectedId ? " is-active" : ""}${
    session.system ? " is-system" : ""
  }`;
  row.dataset.id = session.id;
  row.setAttribute("role", "listitem");
  row.innerHTML = `
    <span class="session-row-top">
      <span class="session-row-name"></span>
      <span class="session-row-count"></span>
    </span>
    <span class="session-row-meta"></span>
    ${
      session.system
        ? `<span class="session-row-tag">${icon("archive", 12)} резервная копия</span>`
        : ""
    }
  `;
  const nameElement = row.querySelector(".session-row-name");
  nameElement.textContent = session.name || "Без названия";
  nameElement.title = "Двойной клик — переименовать";
  row.querySelector(".session-row-count").textContent = String(
    session.tabs.length
  );
  row.querySelector(".session-row-meta").textContent = session.system
    ? `${tabsLabel(session.tabs.length)} · обновлена ${formatDateTime(
        session.updatedAt
      )}`
    : `${tabsLabel(session.tabs.length)} · сохранена ${formatDateTime(
        session.updatedAt
      )}`;
  row.title = session.name || "Без названия";
  return row;
}

function renderSidebar() {
  const sessions = visibleSessions();
  elements.count.textContent = searchQuery
    ? `${sessions.length}/${state.sessions.length}`
    : String(state.sessions.length);

  if (!sessions.length) {
    const empty = document.createElement("div");
    empty.className = "sidebar-empty";
    empty.innerHTML = searchQuery
      ? `<strong>Ничего не найдено</strong><p>Попробуйте другой запрос.</p>`
      : `<strong>Пока нет сессий</strong><p>Сохраните вкладки текущего окна, чтобы начать.</p>`;
    elements.list.replaceChildren(empty);
    return;
  }

  elements.list.replaceChildren(...sessions.map(createSessionRow));

  if (selectedId) {
    requestAnimationFrame(() => {
      const row = elements.list.querySelector(
        `[data-id="${CSS.escape(selectedId)}"]`
      );
      row?.scrollIntoView({ block: "nearest" });
    });
  }
}

function tabRowMarkup(tab, index, total) {
  return `
    <td class="tab-index">${index + 1}</td>
    <td>
      <div class="tab-title-cell">
        ${faviconMarkup(tab)}
        <input class="tab-input title-input" type="text" maxlength="300"
          placeholder="Без заголовка" spellcheck="false" aria-label="Заголовок вкладки ${index + 1}">
      </div>
    </td>
    <td>
      <input class="tab-input url-input" type="text" maxlength="4000"
        placeholder="https://…" spellcheck="false" aria-label="URL вкладки ${index + 1}">
    </td>
    <td>
      <div class="pin-cell">
        <label class="switch" title="Закреплённая вкладка">
          <input class="pin-input" type="checkbox" aria-label="Закрепить вкладку ${index + 1}">
          <span class="track"></span>
        </label>
      </div>
    </td>
    <td>
      <div class="tab-actions">
        <button class="icon-btn" type="button" data-action="open-tab" title="Открыть вкладку" aria-label="Открыть вкладку">${icon(
          "external",
          14
        )}</button>
        <button class="icon-btn" type="button" data-action="up" title="Выше" aria-label="Переместить выше" ${
          index === 0 ? "disabled" : ""
        }>${icon("up", 14)}</button>
        <button class="icon-btn" type="button" data-action="down" title="Ниже" aria-label="Переместить ниже" ${
          index === total - 1 ? "disabled" : ""
        }>${icon("down", 14)}</button>
        <button class="icon-btn danger" type="button" data-action="remove-tab" title="Удалить вкладку" aria-label="Удалить вкладку">${icon(
          "close",
          14
        )}</button>
      </div>
    </td>
  `;
}

function detailMetaMarkup(session) {
  const tabs = session.tabs || [];
  const parts = [
    `<span>${tabsLabel(tabs.length)}</span>`,
    `<span class="dot"></span>`,
    `<span>создана ${formatDateTime(session.createdAt)}</span>`,
    `<span class="dot"></span>`,
    `<span>обновлена ${formatDateTime(session.updatedAt)}</span>`
  ];
  if (session.system) {
    parts.push(
      `<span class="badge warning">${icon("archive", 11)} резервная копия</span>`
    );
  }
  return parts.join("");
}

/** Обновляет только строку с датами, не перестраивая таблицу и не сбрасывая фокус. */
function updateDetailMeta() {
  const session = currentSession();
  const meta = document.getElementById("detail-meta");
  if (!session || !meta) return;
  meta.innerHTML = detailMetaMarkup(session);
}

function renderDetail() {
  const session = currentSession();

  if (!session) {
    elements.detail.innerHTML = `
      <div class="detail-empty">
        <span class="empty-icon">${icon("layers", 24)}</span>
        <strong>Выберите сессию</strong>
        <p>Слева — таблица сохранённых сессий. Можно открыть сессию, изменить её состав или сохранить текущее окно.</p>
        <button class="btn primary" type="button" data-action="new-session">${icon(
          "plus",
          15
        )} Сохранить текущие вкладки</button>
      </div>
    `;
    return;
  }

  const tabs = session.tabs || [];

  const overwriteButton = session.system
    ? ""
    : `<button class="btn small" type="button" data-action="overwrite" title="Заменить состав сессии текущими вкладками">${icon(
        "refresh",
        14
      )} Перезаписать</button>`;

  const tableMarkup = tabs.length
    ? `<table class="tabs-table">
        <colgroup>
          <col class="col-index">
          <col class="col-title">
          <col class="col-url">
          <col class="col-pin">
          <col class="col-actions">
        </colgroup>
        <thead>
          <tr>
            <th>#</th>
            <th>Заголовок</th>
            <th>URL</th>
            <th>Закреп.</th>
            <th></th>
          </tr>
        </thead>
        <tbody id="tabs-body"></tbody>
      </table>`
    : `<div class="tabs-empty">
        <strong>В сессии пока нет вкладок</strong>
        <p>Добавьте URL в поле ниже или перезапишите сессию текущим окном.</p>
      </div>`;

  elements.detail.innerHTML = `
    <div class="detail-head">
      <div class="detail-title">
        <div class="name-row">
          <input id="detail-name" class="name-input" type="text" maxlength="120"
            spellcheck="false" aria-label="Название сессии" title="Нажмите, чтобы переименовать">
          <button class="icon-btn name-edit" type="button" data-action="rename"
            title="Переименовать сессию" aria-label="Переименовать сессию">${icon(
              "edit",
              15
            )}</button>
        </div>
        <div id="detail-meta" class="detail-meta"></div>
      </div>
      <div class="detail-actions">
        <button class="btn primary" type="button" data-action="open" title="Заменить вкладки текущего окна">${icon(
          "external",
          15
        )} Открыть</button>
        <button class="btn" type="button" data-action="open-new">${icon(
          "window",
          15
        )} В новом окне</button>
        <button class="btn" type="button" data-action="append">${icon(
          "plus",
          15
        )} Добавить</button>
      </div>
    </div>

    <div class="detail-toolbar">
      <span class="toolbar-label">${icon("layers", 14)} Вкладки <b id="detail-tab-count">${
        tabs.length
      }</b></span>
      ${overwriteButton}
      <button class="btn small" type="button" data-action="duplicate">${icon(
        "copy",
        14
      )} Дублировать</button>
      <button class="btn small danger" type="button" data-action="delete">${icon(
        "trash",
        14
      )} Удалить</button>
    </div>

    <div class="tabs-scroll" id="tabs-scroll">
      ${tableMarkup}
    </div>

    <form id="add-tab-form" class="add-tab" autocomplete="off">
      <input id="add-url" class="input mono url-field" type="text" maxlength="4000"
        placeholder="https://example.com — добавить вкладку" spellcheck="false" aria-label="URL новой вкладки">
      <input id="add-title" class="input title-field" type="text" maxlength="300"
        placeholder="Заголовок (необязательно)" spellcheck="false" aria-label="Заголовок новой вкладки">
      <button class="btn primary small" type="submit">${icon(
        "plus",
        14
      )} Добавить</button>
    </form>

    <div class="detail-foot">
      <span id="save-status" class="save-status"></span>
      <span>${icon(
        "info",
        13
      )} Изменения сохраняются автоматически в этом браузере</span>
    </div>
  `;

  const nameInput = document.getElementById("detail-name");
  nameInput.value = session.name;

  const meta = document.getElementById("detail-meta");
  meta.innerHTML = detailMetaMarkup(session);

  if (tabs.length) {
    const body = document.getElementById("tabs-body");
    tabs.forEach((tab, index) => {
      const row = document.createElement("tr");
      row.dataset.index = String(index);
      row.innerHTML = tabRowMarkup(tab, index, tabs.length);
      row.querySelector(".title-input").value = tab.title || "";
      const urlInput = row.querySelector(".url-input");
      urlInput.value = tab.url || "";
      if (!tab.url || !isOpenableUrl(normalizeUrlInput(tab.url))) {
        urlInput.classList.add("is-invalid");
      }
      row.querySelector(".pin-input").checked = Boolean(tab.pinned);
      body.appendChild(row);
    });
    wireFavicons(elements.detail);
  }

  setSaveStatus(saveStatusKind);
}

function renderAll() {
  if (selectedId && !state.sessions.some((session) => session.id === selectedId)) {
    selectedId = defaultSessionId();
  }
  if (!selectedId) {
    selectedId = defaultSessionId();
  }
  updateHash();
  renderSidebar();
  renderDetail();
  updateStorageInfo();
}

function scheduleSave(immediate = false) {
  clearTimeout(saveTimer);
  if (immediate) return saveNow();
  setSaveStatus("saving");
  saveTimer = setTimeout(() => saveNow(), 350);
  return Promise.resolve();
}

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  setSaveStatus("saving");
  saveChain = saveChain.then(async () => {
    localSaveInFlight = true;
    setSaveStatus("saving");
    try {
      // Читаем свежее состояние из хранилища и переносим на него только
      // локальные правки. Внешние изменения (новая сессия из popup, резервная
      // копия, lastOpenedAt) при этом сохраняются.
      const normalized = await withStateLock(async () => {
        const latest = await loadState();
        const merged = normalizeState(mergeLocalChanges(syncedState, state, latest));
        return saveState(merged);
      });
      syncedState = cloneState(normalized);
      state = cloneState(normalized);
      setSaveStatus("saved");
      updateStorageInfo();
      if (!state.sessions.some((session) => session.id === selectedId)) {
        selectedId = defaultSessionId();
        updateHash();
        renderSidebar();
        renderDetail();
      } else {
        // Перестраиваем только список (порядок и даты), не трогая поля
        // редактора, в которых пользователь может продолжать печатать.
        renderSidebar();
        updateDetailMeta();
      }
    } catch {
      setSaveStatus("error");
      toast("Не удалось сохранить изменения", "error");
    } finally {
      localSaveInFlight = false;
    }
  });
  return saveChain;
}

function updateRowName(id, name) {
  const row = elements.list.querySelector(
    `[data-id="${CSS.escape(id)}"] .session-row-name`
  );
  if (row) row.textContent = name || "Без названия";
}

function selectSession(id) {
  if (!state.sessions.some((session) => session.id === id)) return;
  selectedId = id;
  updateHash();
  renderSidebar();
  renderDetail();
}

function focusTabField(index, selector) {
  requestAnimationFrame(() => {
    const row = elements.detail.querySelector(`tr[data-index="${index}"]`);
    row?.querySelector(selector)?.focus();
  });
}

function focusSessionName() {
  requestAnimationFrame(() => {
    const input = document.getElementById("detail-name");
    if (!input) return;
    input.focus();
    input.select();
  });
}

function validateUrlInput(input) {
  const value = input.value.trim();
  const valid = Boolean(value) && isOpenableUrl(normalizeUrlInput(value));
  input.classList.toggle("is-invalid", !valid);
  return valid;
}

function openSingleTab(index) {
  const session = currentSession();
  const tab = session?.tabs[index];
  if (!tab) return;
  const url = normalizeUrlInput(tab.url);
  if (!isOpenableUrl(url)) {
    toast("Эту вкладку нельзя открыть в Chrome", "error");
    return;
  }
  chrome.tabs.create({ url, active: true }).catch(() => {
    toast("Не удалось открыть вкладку", "error");
  });
}

function moveTab(index, delta) {
  const session = currentSession();
  if (!session) return;
  const target = index + delta;
  if (index < 0 || target < 0 || target >= session.tabs.length) return;
  const tabs = session.tabs;
  [tabs[index], tabs[target]] = [tabs[target], tabs[index]];
  session.updatedAt = Date.now();
  scheduleSave(true);
  renderDetail();
  renderSidebar();
  focusTabField(target, ".url-input");
}

function removeTab(index) {
  const session = currentSession();
  if (!session || index < 0 || index >= session.tabs.length) return;
  session.tabs.splice(index, 1);
  session.updatedAt = Date.now();
  scheduleSave(true);
  renderDetail();
  renderSidebar();
}

let openingSession = false;

async function openSelected(mode) {
  if (openingSession) return;
  const session = currentSession();
  if (!session) return;

  openingSession = true;
  try {
    await saveNow();
    const response = await sendMessage({
      type: "OPEN_SESSION",
      sessionId: session.id,
      mode
    });

    if (!response.ok) {
      toast(response.error || "Не удалось открыть сессию", "error");
      return;
    }

    if (mode === "replace") return;
    toast(`Открыто: ${tabsLabel(response.opened)}`, "success");
  } finally {
    openingSession = false;
  }
}

async function overwriteSelected() {
  const session = currentSession();
  if (!session || session.system) return;

  if (
    !confirm(
      `Заменить состав сессии «${session.name}» текущими вкладками? Старый список вкладок будет перезаписан.`
    )
  ) {
    return;
  }

  const collected = await collectWindowTabs();
  if (!collected.tabs.length) {
    toast("В текущем окне нет вкладок для сохранения", "error");
    return;
  }

  session.tabs = collected.tabs;
  session.groups = collected.groups;
  session.updatedAt = Date.now();
  await saveNow();
  renderSidebar();
  renderDetail();
  updateStorageInfo();
  toast(`Сессия обновлена: ${tabsLabel(collected.tabs.length)}`, "success");
}

async function duplicateSelected() {
  const session = currentSession();
  if (!session) return;

  await saveNow();
  const copy = duplicateSessionData(session);
  state.sessions.push(copy);
  selectedId = copy.id;
  await saveNow();
  renderAll();
  toast("Сессия дублирована", "success");
}

async function deleteSelected() {
  const session = currentSession();
  if (!session) return;

  const message = session.system
    ? "Удалить резервную копию предыдущих вкладок?"
    : `Удалить сессию «${session.name}»?`;
  if (!confirm(`${message} Действие нельзя отменить.`)) return;

  state.sessions = state.sessions.filter((item) => item.id !== session.id);
  selectedId = defaultSessionId();
  await saveNow();
  renderAll();
  toast("Сессия удалена");
}

let creatingSession = false;

async function createFromCurrentWindow() {
  if (creatingSession) return;
  creatingSession = true;
  try {
    await saveNow();
    const response = await sendMessage({
      type: "SAVE_CURRENT",
      name: getSuggestedName(state.sessions)
    });

    if (!response.ok) {
      toast(response.error || "Не удалось сохранить сессию", "error");
      return;
    }

    const latest = await loadState();
    // Фоновая сессия уже в хранилище. Если пользователь успел что-то
    // напечатать, пока она сохранялась, переносим эти правки поверх.
    state = normalizeState(mergeLocalChanges(syncedState, state, latest));
    syncedState = cloneState(latest);
    selectedId = response.session?.id || defaultSessionId();
    searchQuery = "";
    elements.search.value = "";
    renderAll();
    // Если пользователь продолжал печатать, пока фон сохранял сессию,
    // досохраняем эти правки поверх нового состояния.
    await saveNow();
    toast(`Сохранено: ${tabsLabel(response.saved)}`, "success");
  } finally {
    creatingSession = false;
  }
}

async function exportSessions() {
  const payload = exportPayload(state);
  if (!payload.sessions.length) {
    toast("Нет сессий для экспорта", "error");
    return;
  }

  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json"
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const date = new Date().toISOString().slice(0, 10);
  link.href = url;
  link.download = `tab-sessions-${date}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Экспортировано: ${sessionsLabel(payload.sessions.length)}`, "success");
}

async function importSessions(file) {
  let imported;
  try {
    imported = parseImport(await file.text());
  } catch (error) {
    toast(error?.message || "Не удалось прочитать файл", "error");
    return;
  }

  if (!imported.length) {
    toast("В файле нет сессий", "error");
    return;
  }

  if (
    !confirm(
      `Добавить ${sessionsLabel(imported.length)} к текущим? Существующие сессии останутся на месте.`
    )
  ) {
    return;
  }

  state.sessions.push(...imported);
  selectedId = imported[0].id;
  searchQuery = "";
  elements.search.value = "";
  await saveNow();
  renderAll();
  toast(`Импортировано: ${sessionsLabel(imported.length)}`, "success");
}

async function deleteAllSessions() {
  if (!state.sessions.length) return;
  if (!confirm("Удалить все сессии? Действие нельзя отменить.")) return;

  state.sessions = [];
  selectedId = null;
  await saveNow();
  renderAll();
  toast("Все сессии удалены");
}

function openSettings() {
  elements.settingMode.value =
    state.settings.defaultOpenMode || "replace";
  elements.settingPinned.checked = state.settings.restorePinned !== false;
  elements.settingPinNew.checked = state.settings.pinNewTabs !== false;
  elements.settingGroups.checked = state.settings.restoreGroups !== false;
  elements.settingBackup.checked =
    state.settings.backupBeforeReplace !== false;
  elements.settingsDialog.showModal();
}

function updateSettings() {
  state.settings.defaultOpenMode = elements.settingMode.value;
  state.settings.restorePinned = elements.settingPinned.checked;
  state.settings.pinNewTabs = elements.settingPinNew.checked;
  state.settings.restoreGroups = elements.settingGroups.checked;
  state.settings.backupBeforeReplace = elements.settingBackup.checked;
  scheduleSave(true);
}

function handleSessionListClick(event) {
  const row = event.target.closest(".session-row");
  if (!row) return;
  selectSession(row.dataset.id);
}

function handleSessionListDoubleClick(event) {
  const row = event.target.closest(".session-row");
  if (!row) return;
  selectedId = row.dataset.id;
  renderSidebar();
  renderDetail();

  // Двойной клик по названию в списке — переименование,
  // по остальной части строки — открытие сессии.
  if (event.target.closest(".session-row-name")) {
    focusSessionName();
    return;
  }

  runAction(openSelected("replace"));
}

function handleDetailClick(event) {
  const button = event.target.closest("[data-action]");
  if (!button) return;

  const action = button.dataset.action;
  if (action === "new-session") {
    runAction(createFromCurrentWindow());
    return;
  }

  const session = currentSession();
  if (!session) return;

  const row = button.closest("tr[data-index]");
  const index = row ? Number(row.dataset.index) : -1;

  switch (action) {
    case "rename":
      focusSessionName();
      break;
    case "open":
      runAction(openSelected("replace"));
      break;
    case "open-new":
      runAction(openSelected("newWindow"));
      break;
    case "append":
      runAction(openSelected("append"));
      break;
    case "overwrite":
      runAction(overwriteSelected());
      break;
    case "duplicate":
      runAction(duplicateSelected());
      break;
    case "delete":
      runAction(deleteSelected());
      break;
    case "open-tab":
      if (index >= 0) openSingleTab(index);
      break;
    case "up":
      moveTab(index, -1);
      break;
    case "down":
      moveTab(index, 1);
      break;
    case "remove-tab":
      removeTab(index);
      break;
    default:
      break;
  }
}

function handleDetailInput(event) {
  const target = event.target;
  const session = currentSession();
  if (!session) return;

  if (target.id === "detail-name") {
    session.name = target.value;
    session.updatedAt = Date.now();
    updateRowName(session.id, target.value);
    scheduleSave();
    return;
  }

  const row = target.closest("tr[data-index]");
  if (!row) return;
  const index = Number(row.dataset.index);
  const tab = session.tabs[index];
  if (!tab) return;

  if (target.classList.contains("title-input")) {
    tab.title = target.value;
    session.updatedAt = Date.now();
    scheduleSave();
  } else if (target.classList.contains("url-input")) {
    tab.url = target.value;
    session.updatedAt = Date.now();
    validateUrlInput(target);
    scheduleSave();
  }
}

function handleDetailChange(event) {
  const target = event.target;
  if (!target.classList.contains("pin-input")) return;
  const session = currentSession();
  if (!session) return;
  const row = target.closest("tr[data-index]");
  if (!row) return;
  const tab = session.tabs[Number(row.dataset.index)];
  if (!tab) return;
  tab.pinned = target.checked;
  session.updatedAt = Date.now();
  scheduleSave();
}

function handleDetailFocusOut(event) {
  const target = event.target;

  if (target.id === "detail-name") {
    const session = currentSession();
    if (!session) return;
    const name = target.value.trim() || "Без названия";
    session.name = name;
    target.value = name;
    updateRowName(session.id, name);
    scheduleSave(true);
    return;
  }

  if (!target.classList.contains("url-input")) return;
  const session = currentSession();
  if (!session) return;
  const row = target.closest("tr[data-index]");
  if (!row) return;
  const tab = session.tabs[Number(row.dataset.index)];
  if (!tab) return;

  const normalized = normalizeUrlInput(target.value);
  if (normalized !== target.value) {
    target.value = normalized;
    tab.url = normalized;
    session.updatedAt = Date.now();
    scheduleSave();
  }
  validateUrlInput(target);
}

function handleAddTabSubmit(event) {
  event.preventDefault();
  const session = currentSession();
  if (!session) return;

  const urlInput = document.getElementById("add-url");
  const titleInput = document.getElementById("add-title");
  const url = normalizeUrlInput(urlInput.value);

  if (!url || !isOpenableUrl(url)) {
    toast("Введите корректный http(s) или file URL", "error");
    urlInput.focus();
    return;
  }

  session.tabs.push({
    url,
    title: titleInput.value.trim() || hostOf(url),
    favIconUrl: "",
    pinned: state.settings.pinNewTabs !== false,
    groupId: null
  });
  session.updatedAt = Date.now();
  scheduleSave(true);
  renderDetail();
  renderSidebar();
  updateStorageInfo();
  requestAnimationFrame(() => document.getElementById("add-url")?.focus());
}

function handleSearchInput() {
  searchQuery = elements.search.value.trim();
  renderSidebar();
}

function handleGlobalKeydown(event) {
  if (
    event.key === "F2" &&
    !isEditableTarget(event.target) &&
    !elements.settingsDialog.open &&
    currentSession()
  ) {
    event.preventDefault();
    focusSessionName();
    return;
  }

  if (
    event.key === "/" &&
    !isEditableTarget(event.target) &&
    !elements.settingsDialog.open
  ) {
    event.preventDefault();
    elements.search.focus();
    elements.search.select();
    return;
  }

  if (
    event.key === "Escape" &&
    document.activeElement === elements.search
  ) {
    elements.search.value = "";
    searchQuery = "";
    renderSidebar();
    elements.search.blur();
    return;
  }

  if (
    (event.ctrlKey || event.metaKey) &&
    event.key === "Enter" &&
    !isEditableTarget(event.target) &&
    !elements.settingsDialog.open
  ) {
    event.preventDefault();
    runAction(openSelected("replace"));
  }
}

async function init() {
  elements.openSettings.innerHTML = icon("settings", 18);
  elements.closeSettings.innerHTML = icon("close", 16);
  const searchIcon = document.querySelector(".search-icon");
  if (searchIcon) searchIcon.innerHTML = icon("search", 15);

  state = await loadState();
  syncedState = cloneState(state);

  const hashId = readHashSession();
  selectedId =
    hashId && state.sessions.some((session) => session.id === hashId)
      ? hashId
      : defaultSessionId();

  renderAll();

  elements.search.addEventListener("input", handleSearchInput);
  elements.newSession.addEventListener("click", () =>
    runAction(createFromCurrentWindow())
  );
  elements.openSettings.addEventListener("click", openSettings);
  elements.closeSettings.addEventListener("click", () =>
    elements.settingsDialog.close()
  );
  elements.settingsDone.addEventListener("click", () =>
    elements.settingsDialog.close()
  );
  elements.list.addEventListener("click", handleSessionListClick);
  elements.list.addEventListener("dblclick", handleSessionListDoubleClick);
  elements.detail.addEventListener("click", handleDetailClick);
  elements.detail.addEventListener("input", handleDetailInput);
  elements.detail.addEventListener("change", handleDetailChange);
  elements.detail.addEventListener("focusout", handleDetailFocusOut);
  elements.detail.addEventListener("submit", (event) => {
    if (event.target.id === "add-tab-form") handleAddTabSubmit(event);
  });

  elements.settingMode.addEventListener("change", updateSettings);
  elements.settingPinned.addEventListener("change", updateSettings);
  elements.settingPinNew.addEventListener("change", updateSettings);
  elements.settingGroups.addEventListener("change", updateSettings);
  elements.settingBackup.addEventListener("change", updateSettings);

  elements.exportAll.addEventListener("click", () =>
    runAction(exportSessions())
  );
  elements.exportButton.addEventListener("click", () =>
    runAction(exportSessions())
  );
  elements.importButton.addEventListener("click", () =>
    elements.importFile.click()
  );
  elements.importFile.addEventListener("change", async () => {
    const file = elements.importFile.files?.[0];
    elements.importFile.value = "";
    if (file) await importSessions(file);
  });
  elements.deleteAll.addEventListener("click", () =>
    runAction(deleteAllSessions())
  );

  elements.settingsDialog.addEventListener("click", (event) => {
    if (event.target === elements.settingsDialog) {
      elements.settingsDialog.close();
    }
  });

  document.addEventListener("keydown", handleGlobalKeydown);

  window.addEventListener("hashchange", () => {
    const id = readHashSession();
    if (id && id !== selectedId && state.sessions.some((s) => s.id === id)) {
      selectedId = id;
      renderSidebar();
      renderDetail();
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[STORAGE_KEY]) return;
    const incoming = normalizeState(changes[STORAGE_KEY].newValue);
    if (JSON.stringify(incoming) === JSON.stringify(syncedState)) {
      return;
    }
    // Своя запись или внешнее событие во время неё: итог применит saveNow.
    if (localSaveInFlight) return;
    // В редакторе есть несохранённые правки. Не откатываем их: ближайшее
    // автосохранение прочитает свежее хранилище и сольёт его с правками.
    if (hasLocalChanges()) return;
    syncedState = cloneState(incoming);
    state = incoming;
    if (!state.sessions.some((session) => session.id === selectedId)) {
      selectedId = defaultSessionId();
    }
    renderSidebar();
    renderDetail();
    updateStorageInfo();
    updateHash();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && saveTimer) saveNow();
  });
}

init().catch((error) => {
  toast(error?.message || "Не удалось запустить редактор сессий", "error");
});
