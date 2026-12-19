// Модульные проверки чистой логики lib/store.js (без Chrome).
// Запуск: node tests/store.test.mjs
import assert from "node:assert/strict";
import {
  BACKUP_ID,
  DEFAULT_SETTINGS,
  STORAGE_KEY,
  collectWindowTabs,
  createSession,
  duplicateSessionData,
  exportPayload,
  getSuggestedName,
  isOpenableUrl,
  isRestrictedUrl,
  mergeLocalChanges,
  mutateState,
  normalizeState,
  normalizeUrlInput,
  openableTabs,
  parseImport,
  pickCycleSession
} from "../lib/store.js";

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
}
const clone = (value) => JSON.parse(JSON.stringify(value));
const NOW = Date.now();

await test("константы формата и настроек по умолчанию", () => {
  assert.equal(STORAGE_KEY, "tabSessions.v2");
  assert.equal(BACKUP_ID, "__backup__");
  assert.deepEqual(DEFAULT_SETTINGS, {
    defaultOpenMode: "replace",
    restorePinned: true,
    restoreGroups: true,
    backupBeforeReplace: true,
    pinNewTabs: true
  });
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
});

await test("normalizeUrlInput: схемы, localhost, IP и protocol-relative", () => {
  assert.equal(normalizeUrlInput(""), "");
  assert.equal(normalizeUrlInput("   "), "");
  assert.equal(normalizeUrlInput(null), "");
  assert.equal(normalizeUrlInput("  example.com  "), "https://example.com");
  assert.equal(normalizeUrlInput("www.example.com/a?b=1#c"), "https://www.example.com/a?b=1#c");
  assert.equal(normalizeUrlInput("example.com:8080/x"), "https://example.com:8080/x");
  assert.equal(normalizeUrlInput("localhost"), "http://localhost");
  assert.equal(normalizeUrlInput("localhost:3000"), "http://localhost:3000");
  assert.equal(normalizeUrlInput("localhost:3000/x?y=1"), "http://localhost:3000/x?y=1");
  assert.equal(normalizeUrlInput("127.0.0.1:8080/x"), "http://127.0.0.1:8080/x");
  assert.equal(normalizeUrlInput("192.168.0.10:8000"), "http://192.168.0.10:8000");
  assert.equal(normalizeUrlInput("[::1]:5173/test"), "http://[::1]:5173/test");
  assert.equal(normalizeUrlInput("//cdn.example.com/lib.js"), "https://cdn.example.com/lib.js");
  assert.equal(normalizeUrlInput("http://example.com/a"), "http://example.com/a");
  assert.equal(normalizeUrlInput("HTTPS://EXAMPLE.COM/A"), "HTTPS://EXAMPLE.COM/A");
  assert.equal(normalizeUrlInput("file:///C:/test.html"), "file:///C:/test.html");
  assert.equal(normalizeUrlInput("mailto:user@example.com"), "mailto:user@example.com");
  assert.equal(normalizeUrlInput("data:text/plain,hi"), "data:text/plain,hi");
  assert.equal(normalizeUrlInput("about:blank"), "about:blank");
  assert.equal(normalizeUrlInput("ftp://example.com/file"), "ftp://example.com/file");
});

await test("isRestrictedUrl / isOpenableUrl", () => {
  for (const url of [
    "chrome://settings",
    "chrome://newtab/",
    "chrome-extension://abc/popup.html",
    "chrome-search://local-ntp",
    "chrome-untrusted://foo",
    "devtools://devtools/bundled/inspector.html",
    "edge://version",
    "about:blank",
    "view-source:https://example.com"
  ]) {
    assert.equal(isRestrictedUrl(url), true, url);
    assert.equal(isOpenableUrl(url), false, url);
  }
  assert.equal(isRestrictedUrl(""), true);
  assert.equal(isRestrictedUrl(undefined), true);
  for (const url of ["https://example.com", "http://localhost:3000/x", "FILE:///C:/a.html"]) {
    assert.equal(isRestrictedUrl(url), false, url);
    assert.equal(isOpenableUrl(url), true, url);
  }
  for (const url of ["ftp://example.com", "mailto:a@b.c", "data:text/html,x", "javascript:alert(1)", "not a url", "", null]) {
    assert.equal(isOpenableUrl(url), false, String(url));
  }
});

await test("normalizeState: повреждённые данные не ломают хранилище", () => {
  assert.deepEqual(normalizeState(null), { version: 2, sessions: [], settings: { ...DEFAULT_SETTINGS } });
  assert.deepEqual(normalizeState("мусор"), { version: 2, sessions: [], settings: { ...DEFAULT_SETTINGS } });
  assert.deepEqual(normalizeState({}).sessions, []);
  const fromArray = normalizeState([{ name: "Старый формат" }]);
  assert.equal(fromArray.version, 2);
  assert.equal(fromArray.sessions.length, 1);
  assert.equal(fromArray.sessions[0].name, "Старый формат");
  const state = normalizeState({
    settings: {
      defaultOpenMode: "append",
      restorePinned: false,
      restoreGroups: false,
      backupBeforeReplace: false,
      pinNewTabs: false
    },
    sessions: [
      null,
      "строка",
      {
        id: "",
        name: "   ",
        createdAt: "вчера",
        updatedAt: null,
        lastOpenedAt: "никогда",
        system: "да",
        tabs: [
          null,
          { url: "  https://a.example/  ", title: 42, favIconUrl: 7, pinned: "true", groupId: "нет-такой" },
          { url: "https://b.example/", title: "B", pinned: true, groupId: "g1" },
          { url: "https://c.example/", groupId: 12 }
        ],
        groups: [null, { id: "" }, { id: "g1", title: 5, color: "не-цвет", collapsed: "true" }]
      }
    ]
  });
  assert.equal(state.settings.defaultOpenMode, "append");
  assert.equal(state.settings.restorePinned, false);
  assert.equal(state.settings.restoreGroups, false);
  assert.equal(state.settings.backupBeforeReplace, false);
  assert.equal(state.settings.pinNewTabs, false);
  assert.equal(state.sessions.length, 1, "не-объекты отброшены");
  const session = state.sessions[0];
  assert.match(session.id, /^s_/);
  assert.equal(session.name, "Без названия");
  assert.ok(Number.isFinite(session.createdAt));
  assert.equal(session.updatedAt, session.createdAt, "updatedAt берётся из createdAt");
  assert.equal(session.lastOpenedAt, null);
  assert.equal(session.system, false);
  assert.equal(session.tabs.length, 3);
  assert.deepEqual(session.tabs[0], {
    url: "https://a.example/",
    title: "",
    favIconUrl: "",
    pinned: false,
    groupId: null
  });
  assert.equal(session.tabs[1].pinned, true);
  assert.equal(session.tabs[1].groupId, "g1");
  assert.equal(session.tabs[2].groupId, null, "числовой groupId не считается ссылкой");
  assert.deepEqual(session.groups, [{ id: "g1", title: "", color: "grey", collapsed: false }]);

  for (const mode of ["replace", "newWindow", "append"]) {
    assert.equal(normalizeState({ settings: { defaultOpenMode: mode } }).settings.defaultOpenMode, mode);
  }
  assert.equal(normalizeState({ settings: { defaultOpenMode: "взломать" } }).settings.defaultOpenMode, "replace");
});

await test("createSession: значения по умолчанию и нормализация", () => {
  const before = Date.now();
  const session = createSession({
    name: "  Моя  ",
    tabs: [{ url: " https://a.example ", title: "A", pinned: true }, null],
    groups: [{ id: "g1", title: "G", color: "red", collapsed: true }, { id: "" }]
  });
  const after = Date.now();
  assert.match(session.id, /^s_[0-9a-f-]{36}$/i);
  assert.equal(session.name, "Моя");
  assert.ok(session.createdAt >= before && session.createdAt <= after);
  assert.equal(session.updatedAt, session.createdAt);
  assert.equal(session.lastOpenedAt, null);
  assert.equal(session.system, false);
  assert.deepEqual(session.tabs, [{ url: "https://a.example", title: "A", favIconUrl: "", pinned: true, groupId: null }]);
  assert.deepEqual(session.groups, [{ id: "g1", title: "G", color: "red", collapsed: true }]);
  const fallback = createSession();
  assert.equal(fallback.name, "Без названия");
  assert.deepEqual(fallback.tabs, []);
  assert.deepEqual(fallback.groups, []);
  const system = createSession({ id: "custom", name: "Копия", system: true });
  assert.equal(system.id, "custom");
  assert.equal(system.system, true);
});

await test("getSuggestedName: первый свободный номер", () => {
  assert.equal(getSuggestedName([]), "Сессия 1");
  assert.equal(getSuggestedName([{ name: "Сессия 1" }]), "Сессия 2");
  assert.equal(getSuggestedName([{ name: "Сессия 1" }, { name: "Сессия 3" }]), "Сессия 2");
  assert.equal(getSuggestedName([{ name: "сессия 2" }, { name: "Сессия 1" }, { name: "Сессия 1 (копия)" }]), "Сессия 3");
  assert.equal(getSuggestedName([{ name: "Работа" }, { name: "Сессия 01" }]), "Сессия 2");
  assert.equal(getSuggestedName([{ name: "Работа" }, { name: "Сессия" }]), "Сессия 1");
});

await test("pickCycleSession: порядок, направление, lastOpenedAt и исключение резервной копии", () => {
  assert.equal(pickCycleSession([], 1), null);
  assert.equal(pickCycleSession([{ id: "b", system: true, updatedAt: 999, lastOpenedAt: 999 }], 1), null);
  const sessions = [
    { id: "A", name: "А", updatedAt: 300, lastOpenedAt: null, system: false },
    { id: "C", name: "В", updatedAt: 100, lastOpenedAt: null, system: false },
    { id: "B", name: "Б", updatedAt: 200, lastOpenedAt: null, system: false },
    { id: "backup", name: "Предыдущие вкладки", updatedAt: 999, lastOpenedAt: 999, system: true }
  ];
  const originalOrder = sessions.map((item) => item.id);
  let picked = pickCycleSession(sessions, 1);
  assert.deepEqual(picked, { session: sessions[0], position: 1, total: 3 });
  picked = pickCycleSession(sessions, -1);
  assert.deepEqual(picked, { session: sessions[1], position: 3, total: 3 });
  assert.deepEqual(sessions.map((item) => item.id), originalOrder, "исходный массив не сортируется на месте");

  sessions[0].lastOpenedAt = 10;
  assert.equal(pickCycleSession(sessions, 1).session.id, "B");
  assert.equal(pickCycleSession(sessions, 1).position, 2);
  assert.equal(pickCycleSession(sessions, -1).session.id, "C");
  assert.equal(pickCycleSession(sessions, -1).position, 3);

  sessions[2].lastOpenedAt = 20;
  assert.equal(pickCycleSession(sessions, 1).session.id, "C");
  assert.equal(pickCycleSession(sessions, 1).position, 3);
  assert.equal(pickCycleSession(sessions, -1).session.id, "A");
  assert.equal(pickCycleSession(sessions, -1).position, 1);

  sessions[1].lastOpenedAt = 30;
  assert.equal(pickCycleSession(sessions, 1).session.id, "A", "переход по кругу");
  assert.equal(pickCycleSession(sessions, 1).position, 1);
  assert.equal(pickCycleSession(sessions, -1).session.id, "B");
  assert.equal(pickCycleSession(sessions, -1).position, 2);
  assert.equal(pickCycleSession(sessions, 123).session.id, "A", "положительное направление");
  assert.equal(pickCycleSession(sessions, -999).session.id, "B", "отрицательное направление");

  sessions[0].lastOpenedAt = 40;
  assert.equal(pickCycleSession(sessions, 1).session.id, "B");
  assert.equal(pickCycleSession(sessions, 1).position, 2);
  assert.equal(pickCycleSession(sessions, -1).session.id, "C");
  assert.equal(pickCycleSession(sessions, -1).position, 3);
});

await test("duplicateSessionData: новые id, независимые группы и вкладки", () => {
  const source = {
    id: "old",
    name: "Работа",
    createdAt: 100,
    updatedAt: 200,
    lastOpenedAt: 300,
    system: true,
    groups: [
      { id: "g_1", title: "Одна", color: "blue", collapsed: false },
      { id: "g_2", title: "Две", color: "red", collapsed: true }
    ],
    tabs: [
      { url: "https://a/", title: "A", favIconUrl: "", pinned: false, groupId: "g_1" },
      { url: "https://b/", title: "B", favIconUrl: "", pinned: true, groupId: null },
      { url: "https://c/", title: "C", favIconUrl: "", pinned: false, groupId: "g_2" }
    ]
  };
  const snapshot = clone(source);
  const copy = duplicateSessionData(source);
  assert.match(copy.id, /^s_/);
  assert.notEqual(copy.id, source.id);
  assert.equal(copy.name, "Работа (копия)");
  assert.equal(copy.system, false);
  assert.equal(copy.lastOpenedAt, null);
  assert.ok(copy.createdAt >= NOW && copy.updatedAt === copy.createdAt);
  assert.equal(copy.groups.length, 2);
  assert.equal(new Set(copy.groups.map((group) => group.id)).size, 2);
  for (const group of copy.groups) {
    assert.match(group.id, /^g_/);
    assert.ok(!["g_1", "g_2"].includes(group.id));
  }
  assert.deepEqual(copy.groups.map(({ id, ...rest }) => rest), source.groups.map(({ id, ...rest }) => rest));
  assert.equal(copy.tabs.length, 3);
  assert.equal(copy.tabs[0].groupId, copy.groups[0].id);
  assert.equal(copy.tabs[1].groupId, null);
  assert.equal(copy.tabs[2].groupId, copy.groups[1].id);
  assert.notEqual(copy.tabs[0], source.tabs[0]);
  assert.notEqual(copy.tabs, source.tabs);
  copy.tabs[0].title = "Изменено";
  copy.groups[0].title = "Изменено";
  assert.deepEqual(source, snapshot, "оригинал не меняется");
});

await test("exportPayload: без системной резервной копии, system=false у экспортируемых", () => {
  const state = {
    sessions: [
      { id: "a", name: "A", system: false, tabs: [], groups: [] },
      { id: BACKUP_ID, name: "Предыдущие вкладки", system: true, tabs: [{ url: "https://x/" }], groups: [] },
      { id: "b", name: "B", system: false, tabs: [], groups: [] }
    ]
  };
  const before = clone(state);
  const payload = exportPayload(state);
  assert.equal(payload.format, "tab-sessions");
  assert.equal(payload.version, 2);
  assert.ok(!Number.isNaN(Date.parse(payload.exportedAt)));
  assert.match(payload.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(payload.sessions.map((session) => session.id), ["a", "b"]);
  assert.ok(payload.sessions.every((session) => session.system === false));
  assert.deepEqual(state, before, "исходное состояние не изменено");
});

await test("parseImport: новый id, сброс системных флагов, ошибки формата", () => {
  const raw = {
    format: "tab-sessions",
    version: 2,
    sessions: [
      {
        id: "same",
        name: "  Импорт  ",
        createdAt: 1000,
        updatedAt: 2000,
        lastOpenedAt: 3000,
        system: true,
        tabs: [{ url: " https://a/ ", title: "A", pinned: true, groupId: "g1" }],
        groups: [{ id: "g1", title: "G", color: "green", collapsed: true }]
      },
      { id: "same", name: "Второй", system: true, tabs: [{ url: "https://b/", groupId: "нет" }], groups: [] },
      null,
      "мусор"
    ]
  };
  const before = clone(raw);
  const imported = parseImport(JSON.stringify(raw));
  assert.equal(imported.length, 2, "некорректные элементы отброшены");
  assert.deepEqual(raw, before, "вход не изменён");
  assert.notEqual(imported[0].id, "same");
  assert.notEqual(imported[1].id, "same");
  assert.notEqual(imported[0].id, imported[1].id);
  assert.notEqual(imported[0].id, BACKUP_ID);
  for (const session of imported) {
    assert.equal(session.system, false);
    assert.equal(session.lastOpenedAt, null);
  }
  assert.equal(imported[0].name, "Импорт");
  assert.equal(imported[0].createdAt, 1000);
  assert.equal(imported[0].updatedAt, 2000);
  assert.deepEqual(imported[0].tabs, [
    { url: "https://a/", title: "A", favIconUrl: "", pinned: true, groupId: "g1" }
  ]);
  assert.deepEqual(imported[0].groups, [{ id: "g1", title: "G", color: "green", collapsed: true }]);
  assert.equal(imported[1].tabs[0].groupId, null);
  assert.throws(() => parseImport("не json"), SyntaxError);
  assert.throws(() => parseImport("null"), /Неверный формат файла/);
  assert.throws(() => parseImport("{}"), /Неверный формат файла/);
  assert.throws(() => parseImport('"строка"'), /Неверный формат файла/);
  assert.deepEqual(parseImport('{"sessions":[]}'), []);
  const fromArray = parseImport(JSON.stringify([{ id: BACKUP_ID, name: "Не резервная", createdAt: 5, updatedAt: 6, tabs: [] }]));
  assert.equal(fromArray.length, 1);
  assert.notEqual(fromArray[0].id, BACKUP_ID);
  assert.equal(fromArray[0].system, false);
});

await test("openableTabs: нормализует URL и пропускает неоткрываемые", () => {
  const session = {
    tabs: [
      { url: "example.com", title: "Без схемы", pinned: false, groupId: "g1" },
      { url: "localhost:3000/x", title: "Local", pinned: true, groupId: null },
      { url: "file:///C:/a.html", title: "File", pinned: false, groupId: null },
      { url: "javascript:alert(1)", title: "Плохой", pinned: false, groupId: null },
      { url: "chrome://settings", title: "Служебный", pinned: false, groupId: null }
    ]
  };
  const before = clone(session);
  const opened = openableTabs(session);
  assert.deepEqual(opened.map((tab) => tab.url), [
    "https://example.com",
    "http://localhost:3000/x",
    "file:///C:/a.html"
  ]);
  assert.equal(opened[0].title, "Без схемы");
  assert.equal(opened[0].groupId, "g1");
  assert.equal(opened[1].pinned, true);
  assert.deepEqual(session, before, "исходная сессия не меняется");
  assert.deepEqual(openableTabs(null), []);
  assert.deepEqual(openableTabs({}), []);
});

await test("collectWindowTabs: обычные, закреплённые и сгруппированные вкладки; служебные пропущены", async () => {
  const savedChrome = globalThis.chrome;
  const tabs = [
    { id: 1, windowId: 9, url: "chrome://newtab/", title: "Новая вкладка", pinned: true },
    { id: 2, windowId: 9, url: "https://a.example/", title: "A", favIconUrl: "https://a.example/f.ico", pinned: true, groupId: -1 },
    { id: 3, windowId: 9, url: "https://b.example/", title: "B", pinned: false, groupId: 5 },
    { id: 4, windowId: 9, url: "https://c.example/", title: "C", pinned: false, groupId: 5 },
    { id: 5, windowId: 9, url: "https://d.example/", title: "D", pinned: false, groupId: -1 },
    { id: 6, windowId: 9, url: "chrome-extension://id/sessions.html", title: "Менеджер", pinned: false, groupId: -1 },
    { id: 7, windowId: 9, url: "edge://settings", title: "Настройки", pinned: false, groupId: -1 },
    { id: 8, windowId: 9, title: "Без URL", pinned: false, groupId: -1 }
  ];
  globalThis.chrome = {
    tabs: { query: async (filter) => (filter.windowId === 9 ? tabs : []) },
    tabGroups: {
      query: async ({ windowId }) =>
        windowId === 9
          ? [
              { id: 5, windowId: 9, title: "Работа", color: "blue", collapsed: true },
              { id: 6, windowId: 9, title: "Пустая", color: "red", collapsed: false }
            ]
          : []
    }
  };
  try {
    const collected = await collectWindowTabs(9);
    assert.equal(collected.total, 8);
    assert.equal(collected.skipped, 4, "chrome://, chrome-extension://, edge:// и вкладка без URL");
    assert.equal(collected.tabs.length, 4);
    assert.deepEqual(collected.tabs, [
      { url: "https://a.example/", title: "A", favIconUrl: "https://a.example/f.ico", pinned: true, groupId: null },
      { url: "https://b.example/", title: "B", favIconUrl: "", pinned: false, groupId: "g_5" },
      { url: "https://c.example/", title: "C", favIconUrl: "", pinned: false, groupId: "g_5" },
      { url: "https://d.example/", title: "D", favIconUrl: "", pinned: false, groupId: null }
    ]);
    assert.deepEqual(collected.groups, [{ id: "g_5", title: "Работа", color: "blue", collapsed: true }], "неиспользуемая группа не сохраняется");

    // Без windowId используется currentWindow; группа без API не роняет сохранение.
    globalThis.chrome.tabs.query = async (filter) => (filter.currentWindow ? tabs.slice(0, 1) : []);
    const currentOnly = await collectWindowTabs();
    assert.equal(currentOnly.total, 1);
    assert.equal(currentOnly.tabs.length, 0);
    assert.deepEqual(currentOnly.groups, []);
    globalThis.chrome.tabGroups = undefined;
    globalThis.chrome.tabs.query = async () => tabs.slice(1, 3);
    const noGroupsApi = await collectWindowTabs();
    assert.equal(noGroupsApi.tabs.length, 2);
    assert.ok(noGroupsApi.tabs.every((tab) => tab.groupId === null));
    assert.deepEqual(noGroupsApi.groups, []);
  } finally {
    globalThis.chrome = savedChrome;
  }
});

function makeState(sessions, settings = {}) {
  return normalizeState({
    sessions,
    settings: { ...DEFAULT_SETTINGS, ...settings }
  });
}

function rawSession(id, overrides = {}) {
  return {
    id,
    name: `Сессия ${id}`,
    createdAt: 1000,
    updatedAt: 2000,
    lastOpenedAt: null,
    system: false,
    tabs: [{ url: `https://${id}.example/`, title: `Tab ${id}`, favIconUrl: "", pinned: false, groupId: null }],
    groups: [],
    ...overrides
  };
}

await test("mergeLocalChanges: без локальных правок возвращает свежее состояние", () => {
  const base = makeState([rawSession("a"), rawSession("b")]);
  const latest = makeState([rawSession("c", { createdAt: 3000, updatedAt: 3000 }), rawSession("a"), rawSession("b", { system: true })], { defaultOpenMode: "append" });
  const merged = mergeLocalChanges(clone(base), clone(base), clone(latest));
  assert.deepEqual(merged, normalizeState(latest));
});

await test("mergeLocalChanges: правки редактора переносятся поверх внешних изменений", () => {
  const backupBase = rawSession(BACKUP_ID, { system: true, name: "Предыдущие вкладки", tabs: [{ url: "https://old/", title: "Old" }] });
  const base = makeState([rawSession("a"), rawSession("b"), backupBase, rawSession("c")]);
  const local = clone(base);
  // Локально: переименовали A, поправили заголовок/URL вкладки и дату, удалили C, добавили D.
  local.sessions[0].name = "  Новая A  ";
  local.sessions[0].tabs[0].title = "Правка";
  local.sessions[0].tabs[0].url = " https://edited.example/ ";
  local.sessions[0].tabs.push({ url: "https://example.com/new", title: "Новая", favIconUrl: "", pinned: true, groupId: null });
  local.sessions[0].updatedAt = 5000;
  local.sessions = local.sessions.filter((session) => session.id !== "c");
  local.sessions.push(rawSession("d", { createdAt: 6000, updatedAt: 6000 }));
  local.settings.restoreGroups = false;
  local.settings.pinNewTabs = false;

  // Внешне (фон/другая вкладка): добавили X, обновили lastOpenedAt у A, переписали резервную копию, поменяли настройку.
  const latest = clone(base);
  latest.sessions.unshift(rawSession("x", { createdAt: 7000, updatedAt: 7000 }));
  latest.sessions.find((session) => session.id === "a").lastOpenedAt = 8000;
  const backup = latest.sessions.find((session) => session.id === BACKUP_ID);
  backup.tabs = [{ url: "https://fresh/", title: "Fresh", favIconUrl: "", pinned: true, groupId: null }];
  backup.updatedAt = 8100;
  latest.settings.defaultOpenMode = "newWindow";

  const merged = mergeLocalChanges(base, local, latest);
  assert.deepEqual(merged.sessions.map((session) => session.id), ["x", "a", "b", BACKUP_ID, "d"]);
  const a = merged.sessions.find((session) => session.id === "a");
  assert.equal(a.name, "Новая A", "название нормализовано (trim)");
  assert.equal(a.updatedAt, 5000);
  assert.equal(a.lastOpenedAt, 8000, "внешнее служебное поле сохранено");
  assert.deepEqual(a.tabs.map(({ url, title, pinned }) => ({ url, title, pinned })), [
    { url: "https://edited.example/", title: "Правка", pinned: false },
    { url: "https://example.com/new", title: "Новая", pinned: true }
  ]);
  const freshBackup = merged.sessions.find((session) => session.id === BACKUP_ID);
  assert.deepEqual(freshBackup.tabs, backup.tabs, "внешнее обновление резервной копии не потеряно");
  assert.equal(freshBackup.updatedAt, 8100);
  assert.equal(freshBackup.system, true);
  assert.ok(!merged.sessions.some((session) => session.id === "c"), "локальное удаление сохранено");
  const d = merged.sessions.find((session) => session.id === "d");
  assert.ok(d, "локально добавленная сессия перенесена");
  assert.equal(d.name, "Сессия d");
  assert.ok(merged.sessions.some((session) => session.id === "x"), "внешне добавленная сессия сохранена");
  assert.equal(merged.settings.defaultOpenMode, "newWindow", "внешняя настройка сохранена");
  assert.equal(merged.settings.restoreGroups, false, "локальная настройка применена");
  assert.equal(merged.settings.pinNewTabs, false);
  assert.equal(merged.settings.restorePinned, true);
  assert.equal(merged.version, 2);
});

await test("mergeLocalChanges: локальные добавления/удаления и конфликты не дублируются", () => {
  const base = makeState([rawSession("a"), rawSession("b")]);
  const latest = clone(base);
  latest.sessions.find((session) => session.id === "b").name = "Изменена извне";
  const local = clone(base);
  local.sessions[0].lastOpenedAt = 1234; // как будто локально открыли
  local.sessions[1].name = "Изменена локально";
  const localNew = rawSession("new", { createdAt: 9000, updatedAt: 9000 });
  local.sessions.push(clone(localNew), clone(localNew));
  const merged = mergeLocalChanges(base, local, latest);
  assert.equal(merged.sessions.find((session) => session.id === "a").lastOpenedAt, 1234);
  assert.equal(merged.sessions.find((session) => session.id === "b").name, "Изменена локально", "локальная правка той же записи побеждает");
  assert.equal(merged.sessions.filter((session) => session.id === "new").length, 1, "дубликат id не появляется");

  // Внешнее удаление сессии, которую правили локально: удаление извне побеждает.
  const deletedExternally = clone(base);
  deletedExternally.sessions = deletedExternally.sessions.filter((session) => session.id !== "b");
  const mergedDeleted = mergeLocalChanges(base, local, deletedExternally);
  assert.deepEqual(mergedDeleted.sessions.map((session) => session.id).filter((id) => id !== "new"), ["a"]);

  // Если локальная версия уже совпадает с сохранённой, повторное слияние идемпотентно.
  const once = mergeLocalChanges(base, local, latest);
  const twice = mergeLocalChanges(once, once, clone(once));
  assert.deepEqual(twice, once);
});

await test("mergeLocalChanges: неполные/пустые состояния не роняют слияние", () => {
  const base = makeState([rawSession("a")]);
  const merged = mergeLocalChanges(base, { sessions: [], settings: {} }, { sessions: [rawSession("a"), rawSession("b")] });
  assert.deepEqual(merged.sessions.map((session) => session.id), ["b"], "a удалена локально, b появилась извне");
  assert.deepEqual(merged.settings, { ...DEFAULT_SETTINGS });
  const latestOnly = mergeLocalChanges(null, null, makeState([rawSession("z")]));
  assert.deepEqual(latestOnly.sessions.map((session) => session.id), ["z"]);
  const empty = mergeLocalChanges(undefined, undefined, undefined);
  assert.deepEqual(empty.sessions, []);
});

await test("mutateState: сериализует чтение-изменение-запись и возвращает результат", async () => {
  const savedChrome = globalThis.chrome;
  let stored = { version: 2, sessions: [], settings: { ...DEFAULT_SETTINGS } };
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => {
          await new Promise((resolve) => setTimeout(resolve, 2));
          return { [key]: clone(stored) };
        },
        set: async (patch) => {
          await new Promise((resolve) => setTimeout(resolve, 2));
          stored = clone(patch[STORAGE_KEY]);
        }
      }
    }
  };
  try {
    const results = await Promise.all([
      mutateState((state) => {
        const now = Date.now();
        state.sessions.push({ id: "one", name: "Первая", createdAt: now, updatedAt: now, tabs: [], groups: [] });
        return "one";
      }),
      mutateState((state) => {
        const now = Date.now();
        state.sessions.push({ id: "two", name: "Вторая", createdAt: now, updatedAt: now, tabs: [], groups: [] });
        return "two";
      })
    ]);
    assert.deepEqual(results, ["one", "two"]);
    assert.deepEqual(stored.sessions.map((session) => session.id).sort(), ["one", "two"], "ни одна запись не потеряна");
    assert.equal(stored.sessions.length, 2);
  } finally {
    globalThis.chrome = savedChrome;
  }
});

console.log(`\nИтого: ${passed} успешно, ${failures.length} с ошибками.`);
for (const failure of failures) console.log(" -", failure.name, "::", failure.error.stack || failure.error);
if (failures.length) process.exitCode = 1;
