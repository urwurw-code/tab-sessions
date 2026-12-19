/**
 * Хранилище сессий и работа с вкладками.
 * Данные лежат только локально: chrome.storage.local.
 */

export const STORAGE_KEY = "tabSessions.v2";
export const BACKUP_ID = "__backup__";

export const DEFAULT_SETTINGS = Object.freeze({
  defaultOpenMode: "replace",
  restorePinned: true,
  restoreGroups: true,
  backupBeforeReplace: true,
  pinNewTabs: true
});

export const OPEN_MODES = ["replace", "newWindow", "append"];

const RESTRICTED_SCHEME =
  /^(chrome|chrome-extension|chrome-search|chrome-untrusted|chrome-native|devtools|edge|about|brave|opera|vivaldi|view-source):/i;

const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "file:"]);
const GROUP_COLORS = new Set([
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange"
]);

export function uid(prefix = "s") {
  const random =
    globalThis.crypto && typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${random}`;
}

export function isRestrictedUrl(url) {
  return !url || RESTRICTED_SCHEME.test(url);
}

export function isOpenableUrl(url) {
  if (!url) return false;
  try {
    return OPENABLE_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

/**
 * Приводит ввод пользователя к нормальному URL:
 * example.com -> https://example.com, localhost:3000 -> http://localhost:3000
 */
export function normalizeUrlInput(value) {
  let url = String(value ?? "").trim();
  if (!url) return "";

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  if (/^(mailto|tel|data|about|file|chrome|chrome-extension|edge|view-source):/i.test(url)) {
    return url;
  }
  if (url.startsWith("//")) return `https:${url}`;
  if (
    /^(localhost|127\.0\.0\.1|\[::1\]|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#]|$)/i.test(
      url
    )
  ) {
    return `http://${url}`;
  }
  return `https://${url}`;
}

function normalizeGroup(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) {
    return null;
  }
  return {
    id: raw.id,
    title: typeof raw.title === "string" ? raw.title : "",
    color: GROUP_COLORS.has(raw.color) ? raw.color : "grey",
    collapsed: raw.collapsed === true
  };
}

function normalizeTab(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    url: typeof raw.url === "string" ? raw.url.trim() : "",
    title: typeof raw.title === "string" ? raw.title : "",
    favIconUrl: typeof raw.favIconUrl === "string" ? raw.favIconUrl : "",
    pinned: raw.pinned === true,
    groupId: typeof raw.groupId === "string" && raw.groupId ? raw.groupId : null
  };
}

function normalizeSession(raw) {
  if (!raw || typeof raw !== "object") return null;

  const tabs = Array.isArray(raw.tabs)
    ? raw.tabs.map(normalizeTab).filter(Boolean)
    : [];
  const groups = Array.isArray(raw.groups)
    ? raw.groups.map(normalizeGroup).filter(Boolean)
    : [];

  const groupIds = new Set(groups.map((group) => group.id));
  for (const tab of tabs) {
    if (tab.groupId && !groupIds.has(tab.groupId)) tab.groupId = null;
  }

  const now = Date.now();
  const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : now;

  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : uid(),
    name:
      typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim()
        : "Без названия",
    createdAt,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt,
    lastOpenedAt: Number.isFinite(raw.lastOpenedAt) ? raw.lastOpenedAt : null,
    system: raw.system === true,
    tabs,
    groups
  };
}

function normalizeSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    defaultOpenMode: OPEN_MODES.includes(source.defaultOpenMode)
      ? source.defaultOpenMode
      : DEFAULT_SETTINGS.defaultOpenMode,
    restorePinned: source.restorePinned !== false,
    restoreGroups: source.restoreGroups !== false,
    backupBeforeReplace: source.backupBeforeReplace !== false,
    pinNewTabs: source.pinNewTabs !== false
  };
}

export function normalizeState(raw) {
  const source = Array.isArray(raw) ? { sessions: raw } : raw;
  const data = source && typeof source === "object" ? source : {};
  return {
    version: 2,
    sessions: Array.isArray(data.sessions)
      ? data.sessions.map(normalizeSession).filter(Boolean)
      : [],
    settings: normalizeSettings(data.settings)
  };
}

function copyPlain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deepEqualPlain(first, second) {
  if (first === second) return true;
  if (Array.isArray(first) || Array.isArray(second)) {
    if (!Array.isArray(first) || !Array.isArray(second) || first.length !== second.length) {
      return false;
    }
    return first.every((item, index) => deepEqualPlain(item, second[index]));
  }
  if (
    !first ||
    !second ||
    typeof first !== "object" ||
    typeof second !== "object"
  ) {
    return false;
  }
  const firstKeys = Object.keys(first).filter((key) => first[key] !== undefined);
  const secondKeys = Object.keys(second).filter((key) => second[key] !== undefined);
  if (firstKeys.length !== secondKeys.length) return false;
  return firstKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(second, key) &&
      deepEqualPlain(first[key], second[key])
  );
}

const SESSION_MERGE_KEYS = [
  "name",
  "createdAt",
  "updatedAt",
  "lastOpenedAt",
  "system",
  "tabs",
  "groups"
];

/**
 * Переносит локальные правки редактора (local) поверх самой свежей версии
 * из хранилища (latest). base — состояние, с которым редактор последний раз
 * был синхронизирован. Так внешние изменения (новая сессия из popup,
 * обновление резервной копии, lastOpenedAt) не затирают то, что пользователь
 * в этот момент набирает, и наоборот.
 */
export function mergeLocalChanges(baseState, localState, latestState) {
  const base = baseState && typeof baseState === "object" ? baseState : {};
  const local = localState && typeof localState === "object" ? localState : {};
  const merged = normalizeState(latestState);
  const baseSessions = new Map(
    (Array.isArray(base.sessions) ? base.sessions : []).map((session) => [session.id, session])
  );
  const localSessions = new Map(
    (Array.isArray(local.sessions) ? local.sessions : []).map((session) => [session.id, session])
  );
  const mergedIds = new Set(merged.sessions.map((session) => session.id));
  const resultSessions = [];

  for (const latestSession of merged.sessions) {
    const id = latestSession.id;
    const localSession = localSessions.get(id);
    const baseSession = baseSessions.get(id);

    if (!localSession) {
      // Сессия была в base, но исчезла из local — её удалили в редакторе.
      // Если в base её не было, значит она появилась извне — оставляем.
      if (!baseSession) resultSessions.push(latestSession);
      continue;
    }

    if (!baseSession) {
      // Новая сессия, созданная в редакторе (дубликат/импорт).
      const added = normalizeSession(localSession);
      if (added) resultSessions.push(added);
      continue;
    }

    const next = { ...latestSession };
    for (const key of SESSION_MERGE_KEYS) {
      if (!deepEqualPlain(localSession[key], baseSession[key])) {
        next[key] = copyPlain(localSession[key]);
      }
    }
    const normalized = normalizeSession(next);
    if (normalized) resultSessions.push(normalized);
  }

  const addedIds = new Set();
  for (const localSession of Array.isArray(local.sessions) ? local.sessions : []) {
    if (
      mergedIds.has(localSession.id) ||
      addedIds.has(localSession.id) ||
      baseSessions.has(localSession.id)
    ) {
      continue;
    }
    const added = normalizeSession(localSession);
    if (added) {
      addedIds.add(added.id);
      resultSessions.push(added);
    }
  }

  // Настройки сливаем по полям: внешнее изменение одного переключателя
  // не должно затирать локальное изменение другого.
  const settings = { ...merged.settings };
  const localSettings = local.settings && typeof local.settings === "object" ? local.settings : {};
  const baseSettings = base.settings && typeof base.settings === "object" ? base.settings : {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!deepEqualPlain(localSettings[key], baseSettings[key])) {
      settings[key] = localSettings[key];
    }
  }

  return normalizeState({ sessions: resultSessions, settings: normalizeSettings(settings) });
}

export async function loadState() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  return normalizeState(result ? result[STORAGE_KEY] : null);
}

export async function saveState(state) {
  const normalized = normalizeState(state);
  await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
  return normalized;
}

const STATE_LOCK_NAME = "tab-sessions-state";
let fallbackLock = Promise.resolve();

/** Сериализует операции чтения-изменения-записи между всеми страницами расширения. */
export function withStateLock(callback) {
  const locks = globalThis.navigator && globalThis.navigator.locks;
  if (locks && typeof locks.request === "function") {
    return locks.request(STATE_LOCK_NAME, callback);
  }
  // Если Web Locks недоступны (например, в модульном тесте Node.js),
  // сериализуем операции хотя бы внутри этого контекста.
  const result = fallbackLock.then(() => callback());
  fallbackLock = result.catch(() => undefined);
  return result;
}

/**
 * Читает состояние, даёт изменить и сохраняет под блокировкой,
 * чтобы несколько страниц расширения не перетирали данные друг друга.
 */
export async function mutateState(mutator) {
  return withStateLock(async () => {
    const state = await loadState();
    const result = await mutator(state);
    await saveState(state);
    return result;
  });
}

export function createSession({
  name,
  tabs = [],
  groups = [],
  system = false,
  id = null
} = {}) {
  const now = Date.now();
  return {
    id: id || uid(),
    name: String(name || "").trim() || "Без названия",
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: null,
    system: Boolean(system),
    tabs: tabs.map(normalizeTab).filter(Boolean),
    groups: groups.map(normalizeGroup).filter(Boolean)
  };
}

/**
 * Выбирает сессию для переключения по кругу. Порядок стабилен (updatedAt),
 * а текущая сессия определяется по lastOpenedAt — иначе после каждого
 * открытия она снова оказывалась бы первой.
 */
export function pickCycleSession(sessions = [], direction = 1) {
  const list = sessions
    .filter((session) => !session.system)
    .sort(
      (first, second) =>
        (second.updatedAt || 0) - (first.updatedAt || 0) ||
        String(first.name || "").localeCompare(String(second.name || ""), "ru")
    );

  if (!list.length) return null;

  const current = list.reduce(
    (latest, session) =>
      (session.lastOpenedAt || 0) > (latest?.lastOpenedAt || 0)
        ? session
        : latest,
    null
  );
  const currentIndex = current ? list.indexOf(current) : -1;
  const step = direction < 0 ? -1 : 1;
  const nextIndex =
    currentIndex === -1
      ? step > 0
        ? 0
        : list.length - 1
      : (currentIndex + step + list.length) % list.length;

  return {
    session: list[nextIndex],
    position: nextIndex + 1,
    total: list.length
  };
}

export function getSuggestedName(sessions = []) {
  const used = new Set();
  for (const session of sessions) {
    const match = /^Сессия\s+(\d+)/i.exec(session.name || "");
    if (match) used.add(Number(match[1]));
  }
  let number = 1;
  while (used.has(number)) number += 1;
  return `Сессия ${number}`;
}

/**
 * Собирает вкладки окна вместе с группами. Служебные страницы
 * (chrome://, расширения, devtools и т.п.) пропускаются.
 */
export async function collectWindowTabs(windowId) {
  const hasWindow = Number.isInteger(windowId);
  const tabsInWindow = await chrome.tabs.query(
    hasWindow ? { windowId } : { currentWindow: true }
  );

  let groups = [];
  const targetWindowId = hasWindow ? windowId : tabsInWindow[0]?.windowId;
  if (
    Number.isInteger(targetWindowId) &&
    chrome.tabGroups &&
    typeof chrome.tabGroups.query === "function"
  ) {
    try {
      groups = await chrome.tabGroups.query({ windowId: targetWindowId });
    } catch {
      groups = [];
    }
  }

  const groupMap = new Map();
  const savedGroups = [];
  for (const group of groups) {
    const id = `g_${group.id}`;
    groupMap.set(group.id, id);
    savedGroups.push({
      id,
      title: group.title || "",
      color: GROUP_COLORS.has(group.color) ? group.color : "grey",
      collapsed: Boolean(group.collapsed)
    });
  }

  const tabs = [];
  let total = 0;

  for (const tab of tabsInWindow) {
    total += 1;
    if (!tab.url || isRestrictedUrl(tab.url)) continue;
    tabs.push({
      url: tab.url,
      title: tab.title || "",
      favIconUrl: tab.favIconUrl || "",
      pinned: Boolean(tab.pinned),
      groupId:
        Number.isInteger(tab.groupId) && tab.groupId >= 0
          ? groupMap.get(tab.groupId) || null
          : null
    });
  }

  const usedGroups = new Set(tabs.map((tab) => tab.groupId).filter(Boolean));
  return {
    tabs,
    groups: savedGroups.filter((group) => usedGroups.has(group.id)),
    total,
    skipped: total - tabs.length
  };
}

export function openableTabs(session) {
  return (session?.tabs || [])
    .map((tab) => ({ ...tab, url: normalizeUrlInput(tab.url) }))
    .filter((tab) => isOpenableUrl(tab.url));
}

export function duplicateSessionData(session) {
  const groupMap = new Map();
  const groups = (session.groups || []).map((group) => {
    const id = uid("g");
    groupMap.set(group.id, id);
    return { ...group, id };
  });
  const tabs = (session.tabs || []).map((tab) => ({
    ...tab,
    groupId: tab.groupId ? groupMap.get(tab.groupId) || null : null
  }));
  const now = Date.now();
  return {
    id: uid(),
    name: `${session.name || "Сессия"} (копия)`,
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: null,
    system: false,
    tabs,
    groups
  };
}

export function exportPayload(state) {
  return {
    format: "tab-sessions",
    version: 2,
    exportedAt: new Date().toISOString(),
    sessions: state.sessions
      .filter((session) => !session.system)
      .map((session) => ({ ...session, system: false }))
  };
}

export function parseImport(raw) {
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data?.sessions)
      ? data.sessions
      : null;

  if (!list) throw new Error("Неверный формат файла");

  return list
    .map(normalizeSession)
    .filter(Boolean)
    .map((session) => ({
      ...session,
      id: uid(),
      system: false,
      lastOpenedAt: null
    }));
}
