// End-to-end проверка Tab Sessions в настоящем Chromium (headless).
// Запуск: node tests/e2e.mjs
// Для запуска вне песочницы DSH: см. README/комментарий в cdp.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, startStaticServer, sleep, waitFor, Cdp } from "./cdp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "tabSessions.v2";

const routes = {};
for (const [name, title] of Object.entries({
  alpha: "Alpha Page",
  beta: "Beta Page",
  gamma: "Gamma Page",
  delta: "Delta Page",
  epsilon: "Epsilon Page",
  zeta: "Zeta Page",
  eta: "Eta Page",
  theta: "Theta Page"
})) {
  routes[`/${name}`] = { title, body: `<title>${title}</title><main><h1>${name}</h1></main>` };
}
const server = await startStaticServer(routes);
const base = server.base;

// На Linux/macOS можно задать CHROME_PATH; на этой машине удобнее Chromium,
// потому что стабильный Google Chrome игнорирует --load-extension.
const chromium =
  process.env.CHROME_PATH ||
  (process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA || "", "Chromium", "Application", "chrome.exe")
    : "chromium");
const chrome = await launchChrome({
  extensionDir: root,
  chromePath: chromium,
  extraArgs: ["--no-sandbox"]
});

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

const q = (value) => JSON.stringify(value);

let worker;
let workerPage;
let managerNew;
let popup;
let extId;
let managerUrl;
let popupUrl;
let windowId;
let tabIds = {};
let groupId;
let state;
let firstSession;
let popupTabId;
let managerPage;
let cdpManager;

async function readState() {
  return worker.evaluate(
    `(async () => (await chrome.storage.local.get(${q(KEY)}))[${q(KEY)}] ?? null)()`
  );
}

async function tabsOf(targetWindowId = windowId) {
  return worker.evaluate(
    `(async () => chrome.tabs.query({ windowId: ${Number(targetWindowId)} }))()`
  );
}

async function groupsOf(targetWindowId = windowId) {
  return worker.evaluate(
    `(async () => chrome.tabGroups.query({ windowId: ${Number(targetWindowId)} }))()`
  );
}

async function windows() {
  return worker.evaluate(`(async () => chrome.windows.getAll({ populate: false }))()`);
}

/** URL в том виде, в каком его приводит Chrome (например, с завершающим /). */
function canonUrl(value) {
  try {
    return new URL(value).href;
  } catch {
    return value;
  }
}

/** Вкладки самого расширения (менеджер, popup) не считаются вкладками сессии. */
function contentTabs(tabs) {
  return tabs.filter((tab) => !String(tab.url || "").startsWith("chrome-extension://"));
}

async function pageReady(cdp, expression) {
  return waitFor(() => cdp.evaluate(`(() => { try { return Boolean(${expression}); } catch { return false; } })()`), {
    label: expression
  });
}

async function openExtensionPage(url, { targetWindowId = null } = {}) {
  const tabId = await worker.evaluate(
    `(async () => (await chrome.tabs.create({ url: ${q(url)}, active: true${
      targetWindowId ? `, windowId: ${Number(targetWindowId)}` : ""
    } })).id)()`
  );
  const target = await waitFor(
    async () =>
      (await chrome.listTargets()).find(
        (item) => item.type === "page" && item.url.split("#")[0] === url.split("#")[0]
      ),
    { label: `target ${url}` }
  );
  const cdp = await new Cdp(target.webSocketDebuggerUrl).connect();
  return { tabId, cdp };
}

async function runInPage(cdp, fn, ...args) {
  const call = `(${fn.toString()})(${args.map(q).join(", ")})`;
  return cdp.evaluate(`(async () => await (${call}))()`);
}

/** Создание вкладок и групп в основном окне — как это сделал бы пользователь. */
async function setupWindowTabs() {
  const made = await worker.evaluate(`(async () => {
    const base = ${q(base)};
    const out = {};
    out.alpha = (await chrome.tabs.create({ windowId: ${windowId}, url: base + "/alpha", active: false })).id;
    out.beta = (await chrome.tabs.create({ windowId: ${windowId}, url: base + "/beta", active: false })).id;
    out.gamma = (await chrome.tabs.create({ windowId: ${windowId}, url: base + "/gamma", active: false })).id;
    out.delta = (await chrome.tabs.create({ windowId: ${windowId}, url: base + "/delta", active: false })).id;
    out.restricted = (await chrome.tabs.create({ windowId: ${windowId}, url: "chrome://version", active: false })).id;
    await chrome.tabs.update(out.alpha, { pinned: true });
    out.realGroupId = await chrome.tabs.group({ tabIds: [out.beta, out.gamma] });
    await chrome.tabGroups.update(out.realGroupId, { title: "Работа", color: "blue", collapsed: false });
    return out;
  })()`);
  tabIds = made;
  groupId = made.realGroupId;
  return made;
}

async function waitLocalTitles() {
  await waitFor(
    () =>
      worker.evaluate(`(async () => {
        const expected = { ${tabIds.alpha}: "Alpha Page", ${tabIds.beta}: "Beta Page", ${tabIds.gamma}: "Gamma Page", ${tabIds.delta}: "Delta Page" };
        for (const [id, title] of Object.entries(expected)) {
          const tab = await chrome.tabs.get(Number(id));
          if (tab.title !== title) return false;
        }
        return true;
      })()`),
    { timeout: 20000, label: "local test pages loaded" }
  );
}

async function snapshotManager() {
  return runInPage(cdpManager, async () => {
    const value = (selector) => document.querySelector(selector)?.value ?? null;
    const text = (selector) => document.querySelector(selector)?.textContent ?? null;
    const rows = [...document.querySelectorAll("#session-list .session-row")].map((row) => ({
      id: row.dataset.id,
      name: row.querySelector(".session-row-name")?.textContent,
      count: row.querySelector(".session-row-count")?.textContent,
      active: row.classList.contains("is-active"),
      system: row.classList.contains("is-system"),
      meta: row.querySelector(".session-row-meta")?.textContent,
      tag: row.querySelector(".session-row-tag")?.textContent?.trim() || null
    }));
    const tabs = [...document.querySelectorAll("#tabs-body tr")].map((row) => ({
      index: row.dataset.index,
      title: row.querySelector(".title-input").value,
      url: row.querySelector(".url-input").value,
      pinned: row.querySelector(".pin-input").checked,
      invalid: row.querySelector(".url-input").classList.contains("is-invalid"),
      hasFavicon: Boolean(row.querySelector(".favicon-img")),
      upDisabled: row.querySelector('[data-action="up"]').disabled,
      downDisabled: row.querySelector('[data-action="down"]').disabled
    }));
    return {
      rows,
      tabs,
      selectedId: rows.find((row) => row.active)?.id ?? null,
      count: text("#session-count"),
      name: value("#detail-name"),
      meta: text("#detail-meta"),
      detailTabCount: text("#detail-tab-count"),
      saveStatus: text("#save-status")?.trim(),
      emptyTitle: text(".detail-empty strong"),
      sidebarEmpty: text(".sidebar-empty strong"),
      storageInfo: text("#storage-info"),
      settingsOpen: document.getElementById("settings-dialog").open,
      hasOverwrite: Boolean(document.querySelector('[data-action="overwrite"]')),
      hasSystemBadge: Boolean(document.querySelector("#detail-meta .badge.warning")),
      toast: text("#toast")
    };
  });
}

function expectedSessionTabs(raw) {
  return raw.map((tab) => ({
    title: tab.title,
    url: tab.url,
    pinned: tab.pinned,
    inGroup: Boolean(tab.groupId)
  }));
}

try {
  // ------------------------------------------------------------------ запуск
  const managerTarget = await waitFor(
    async () =>
      (await chrome.listTargets()).find(
        (item) => item.type === "page" && item.url.includes("/sessions.html")
      ),
    { timeout: 20000, label: "страница менеджера после установки" }
  );
  extId = new URL(managerTarget.url).host;
  managerUrl = `chrome-extension://${extId}/sessions.html`;
  popupUrl = `chrome-extension://${extId}/popup.html`;

  const workerTarget = await waitFor(
    async () =>
      (await chrome.listTargets()).find(
        (item) => item.type === "service_worker" && item.url === `chrome-extension://${extId}/background.js`
      ),
    { label: "service worker расширения" }
  );
  worker = await new Cdp(workerTarget.webSocketDebuggerUrl).connect();
  workerPage = await worker.evaluate(`(async () => chrome.runtime.getManifest().name)()`);
  cdpManager = await new Cdp(managerTarget.webSocketDebuggerUrl).connect();

  await test("манифест и service worker загружены", async () => {
    assert.equal(workerPage, "Tab Sessions — сессии вкладок");
    const manifest = await worker.evaluate(`(() => chrome.runtime.getManifest())()`);
    assert.equal(manifest.manifest_version, 3);
    assert.deepEqual(manifest.permissions.slice().sort(), [
      "contextMenus",
      "storage",
      "tabGroups",
      "tabs",
      "unlimitedStorage"
    ]);
    assert.equal(manifest.commands["save-session"].suggested_key.default, "Ctrl+Shift+S");
    assert.equal(manifest.commands["open-manager"].suggested_key.default, "Alt+Shift+M");
    assert.equal(manifest.commands["next-session"].suggested_key.default, "Alt+Shift+Right");
    assert.equal(manifest.commands["prev-session"].suggested_key.default, "Alt+Shift+Left");
  });

  await test("при установке открывается пустая таблица сессий", async () => {
    await pageReady(cdpManager, `document.querySelector(".detail-empty strong")?.textContent === "Выберите сессию"`);
    await pageReady(cdpManager, `document.querySelector(".sidebar-empty strong")?.textContent === "Пока нет сессий"`);
    const snap = await snapshotManager();
    assert.equal(snap.count, "0");
    assert.equal(snap.emptyTitle, "Выберите сессию");
    assert.equal(snap.sidebarEmpty, "Пока нет сессий");
    assert.equal((await readState())?.sessions?.length ?? 0, 0, "хранилище изначально пустое");
    const allTabs = await worker.evaluate(`(async () => chrome.tabs.query({}))()`);
    const managerTab = allTabs.find((tab) => tab.url.startsWith(managerUrl));
    assert.ok(managerTab, "вкладка менеджера существует");
    windowId = managerTab.windowId;
  });

  await test("сохранение из popup: обычные, закреплённые вкладки и группы", async () => {
    await setupWindowTabs();
    await waitLocalTitles();

    const opened = await openExtensionPage(popupUrl);
    popupTabId = opened.tabId;
    popup = opened.cdp;
    // popup открыт как обычная вкладка этого же окна; сам popup — служебная
    // страница расширения и не должен попадать в сессию.
    await pageReady(popup, `document.getElementById("tab-count")?.textContent === "4 вкладки"`);
    assert.equal(
      await popup.evaluate(`document.getElementById("session-total").textContent`),
      "0 сессий"
    );
    assert.equal(await popup.evaluate(`document.getElementById("session-name").value`), "Сессия 1");

    await popup.evaluate(`(() => {
      const input = document.getElementById("session-name");
      input.value = "Моя сессия";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("save-current").click();
    })()`);
    await pageReady(popup, `document.querySelector(".session-item .session-name")?.textContent === "Моя сессия"`);
    await waitFor(async () => (await readState())?.sessions?.length === 1, { label: "сессия в хранилище" });

    state = await readState();
    firstSession = state.sessions[0];
    assert.equal(firstSession.name, "Моя сессия");
    assert.equal(firstSession.system, false);
    assert.equal(firstSession.tabs.length, 4, "служебные chrome://, chrome-extension:// и about: пропущены");
    assert.ok(!firstSession.tabs.some((tab) => /^(chrome|about):/.test(tab.url)));
    byUrl: {
      const alpha = firstSession.tabs.find((tab) => tab.url === `${base}/alpha`);
      const beta = firstSession.tabs.find((tab) => tab.url === `${base}/beta`);
      const gamma = firstSession.tabs.find((tab) => tab.url === `${base}/gamma`);
      const delta = firstSession.tabs.find((tab) => tab.url === `${base}/delta`);
      assert.ok(alpha && beta && gamma && delta, "все четыре страницы сохранены");
      assert.equal(alpha.title, "Alpha Page");
      assert.equal(alpha.pinned, true);
      assert.equal(beta.pinned, false);
      assert.equal(delta.pinned, false);
      assert.equal(firstSession.groups.length, 1);
      assert.deepEqual(
        {
          title: firstSession.groups[0].title,
          color: firstSession.groups[0].color,
          collapsed: firstSession.groups[0].collapsed
        },
        { title: "Работа", color: "blue", collapsed: false }
      );
      assert.equal(beta.groupId, firstSession.groups[0].id);
      assert.equal(gamma.groupId, firstSession.groups[0].id);
      assert.equal(alpha.groupId, null);
      assert.equal(delta.groupId, null);
    }
    assert.equal(await popup.evaluate(`document.getElementById("toast").textContent`), "Сессия сохранена: 4 вкладки");
    assert.ok(Number.isFinite(firstSession.createdAt) && firstSession.createdAt > 0);
    assert.equal(firstSession.updatedAt, firstSession.createdAt);
    assert.equal(firstSession.lastOpenedAt, null);
    const second = await popup.evaluate(`document.getElementById("session-name").value`);
    assert.match(second, /^Сессия \d+$/);
    assert.equal(await popup.evaluate(`document.querySelectorAll(".session-item").length`), 1);
  });

  await test("менеджер показывает сохранённую сессию и точные даты", async () => {
    await worker.evaluate(`(async () => chrome.tabs.remove(${popupTabId}))()`);
    // Возвращаем фокус на вкладку менеджера: в фоновой вкладке Chrome
    // приостанавливает requestAnimationFrame, который использует редактор.
    await worker.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((item) => item.url.startsWith(${q(managerUrl)}));
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return tab.id;
    })()`);
    await pageReady(cdpManager, `document.querySelectorAll("#session-list .session-row").length === 1`);
    await pageReady(cdpManager, `document.querySelectorAll("#tabs-body tr").length === 4`);
    const snap = await snapshotManager();
    assert.equal(snap.rows[0].name, "Моя сессия");
    assert.equal(snap.rows[0].count, "4");
    assert.equal(snap.rows[0].active, true);
    assert.equal(snap.rows[0].system, false);
    assert.equal(snap.selectedId, firstSession.id);
    assert.equal(snap.name, "Моя сессия");
    assert.equal(snap.detailTabCount, "4");
    assert.match(snap.meta, /создана \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}/);
    assert.match(snap.meta, /обновлена \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}/);
    assert.equal(snap.tabs.length, firstSession.tabs.length);
    for (const row of snap.tabs) {
      const tab = firstSession.tabs.find((item) => item.url === row.url);
      assert.ok(tab, `неизвестный URL в таблице: ${row.url}`);
      assert.equal(row.title, tab.title);
      assert.equal(row.pinned, tab.pinned);
      assert.equal(row.invalid, false);
      assert.equal(row.hasFavicon, Boolean(tab.favIconUrl));
    }
    assert.equal(snap.tabs[0].upDisabled, true);
    assert.equal(snap.tabs[3].downDisabled, true);
    assert.equal(snap.hasOverwrite, true);
    assert.equal(snap.hasSystemBadge, false);
    assert.match(snap.storageInfo, /1 сессия/);
    // Строки идут в том же порядке, что вкладки в Chrome.
    const actualTabs = await tabsOf();
    const strip = actualTabs.filter((tab) => firstSession.tabs.some((item) => item.url === tab.url));
    assert.deepEqual(snap.tabs.map((row) => row.url), strip.map((tab) => tab.url));
  });

  await test("поиск по названию сессии и содержимому вкладок", async () => {
    const search = async (value) =>
      runInPage(cdpManager, (text) => {
        const input = document.getElementById("search");
        input.value = text;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return {
          rows: [...document.querySelectorAll(".session-row-name")].map((el) => el.textContent),
          empty: document.querySelector(".sidebar-empty strong")?.textContent ?? null,
          count: document.getElementById("session-count").textContent,
          activeName: document.getElementById("detail-name").value
        };
      }, value);

    let result = await search("gamma");
    assert.deepEqual(result.rows, ["Моя сессия"]);
    assert.equal(result.count, "1/1");

    result = await search("ALPHA PAGE");
    assert.deepEqual(result.rows, ["Моя сессия"], "поиск по заголовку вкладки без учёта регистра");

    result = await search(`${base}/delta`);
    assert.deepEqual(result.rows, ["Моя сессия"], "поиск по URL вкладки");

    result = await search("моя сесс");
    assert.deepEqual(result.rows, ["Моя сессия"], "поиск по названию сессии");

    result = await search("несуществующий-запрос");
    assert.equal(result.rows.length, 0);
    assert.equal(result.empty, "Ничего не найдено");
    assert.equal(result.count, "0/1");

    result = await search("");
    assert.deepEqual(result.rows, ["Моя сессия"]);
    assert.equal(result.count, "1");
  });

  // Дальше — редактирование, открытие и резервные копии.
  await editTests();
  await openTests();
  await dataTests();
  await finalTests();
} catch (error) {
  console.error("НЕОБРАБОТАННАЯ ОШИБКА:", error);
  failures.push({ name: "необработанная ошибка", error });
} finally {
  for (const client of [popup, cdpManager, managerNew, worker]) {
    try {
      client?.close();
    } catch {}
  }
  await chrome.close();
  await server.close();
}

async function editTests() {
  const betaUrl = `${base}/beta`;
  const alphaUrl = `${base}/alpha`;
  const deltaUrl = `${base}/delta`;
  const firstUpdatedAt = firstSession.updatedAt;

  await test("редактор: переименование сессии, F2 и автосохранение", async () => {
    const response = await runInPage(cdpManager, () => {
      const input = document.getElementById("detail-name");
      input.focus();
      input.value = "Рабочая сессия";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const sidebarName = document.querySelector(".session-row.is-active .session-row-name").textContent;
      input.blur();
      return { sidebarName, focusedAfterBlur: document.activeElement?.id ?? null };
    });
    assert.equal(response.sidebarName, "Рабочая сессия", "название в списке обновляется сразу");
    await waitFor(async () => (await readState()).sessions[0].name === "Рабочая сессия", {
      label: "сохранённое название"
    });
    state = await readState();
    firstSession = state.sessions[0];
    assert.ok(firstSession.updatedAt > firstUpdatedAt, "updatedAt обновляется при переименовании");
    const snap = await snapshotManager();
    assert.equal(snap.name, "Рабочая сессия");
    assert.equal(snap.rows[0].name, "Рабочая сессия");

    // F2 из любого нередактируемого места фокусирует и выделяет название.
    const afterF2 = await runInPage(cdpManager, async () => {
      document.activeElement?.blur();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true }));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        id: document.activeElement?.id,
        selectionStart: document.activeElement?.selectionStart,
        selectionEnd: document.activeElement?.selectionEnd,
        length: document.activeElement?.value?.length
      };
    });
    assert.equal(afterF2.id, "detail-name");
    assert.equal(afterF2.selectionStart, 0);
    assert.equal(afterF2.selectionEnd, afterF2.length);
    await runInPage(cdpManager, () => document.activeElement?.blur());
    await sleep(80);
  });

  await test("редактор: заголовок и URL вкладки, нормализация URL", async () => {
    const during = await runInPage(cdpManager, (url) => {
      const row = [...document.querySelectorAll("#tabs-body tr")].find(
        (item) => item.querySelector(".url-input").value === url
      );
      const title = row.querySelector(".title-input");
      title.focus();
      title.value = "Бета — изменено";
      title.dispatchEvent(new Event("input", { bubbles: true }));
      const urlInput = row.querySelector(".url-input");
      urlInput.focus();
      urlInput.value = "beta.example";
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
      const invalidWhileTyping = urlInput.classList.contains("is-invalid");
      urlInput.blur();
      return {
        invalidWhileTyping,
        normalizedValue: urlInput.value,
        invalidAfterBlur: urlInput.classList.contains("is-invalid")
      };
    }, betaUrl);
    assert.equal(during.invalidWhileTyping, false, "URL без схемы считается допустимым");
    assert.equal(during.normalizedValue, "https://beta.example");
    assert.equal(during.invalidAfterBlur, false);
    await waitFor(
      async () => {
        const stored = await readState();
        const tab = stored.sessions[0].tabs.find((item) => item.title === "Бета — изменено");
        return tab?.url === "https://beta.example";
      },
      { label: "автосохранение заголовка и URL" }
    );
    state = await readState();
    firstSession = state.sessions[0];
    const beta = firstSession.tabs.find((tab) => tab.title === "Бета — изменено");
    assert.equal(beta.url, "https://beta.example");
    assert.equal(beta.pinned, false);
    assert.equal(beta.groupId, firstSession.groups[0].id, "привязка к группе сохраняется при редактировании");
    assert.ok(firstSession.updatedAt > firstUpdatedAt);
    const snap = await snapshotManager();
    const row = snap.tabs.find((item) => item.title === "Бета — изменено");
    assert.equal(row.url, "https://beta.example");
    assert.equal(row.invalid, false);
  });

  await test("редактор: некорректный URL помечается и не открывается", async () => {
    const result = await runInPage(cdpManager, async (url) => {
      const find = () =>
        [...document.querySelectorAll("#tabs-body tr")].find(
          (item) => item.querySelector(".url-input").value === url
        );
      const row = find();
      row.querySelector(".url-input").focus();
      row.querySelector(".url-input").value = "javascript:alert(1)";
      row.querySelector(".url-input").dispatchEvent(new Event("input", { bubbles: true }));
      const invalidWhileTyping = row.querySelector(".url-input").classList.contains("is-invalid");
      row.querySelector(".url-input").blur();
      const valueAfterBlur = row.querySelector(".url-input").value;
      const invalidAfterBlur = row.querySelector(".url-input").classList.contains("is-invalid");
      row.querySelector('[data-action="open-tab"]').click();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const toastText = document.getElementById("toast")?.textContent;
      return { invalidWhileTyping, valueAfterBlur, invalidAfterBlur, toastText };
    }, alphaUrl);
    assert.equal(result.invalidWhileTyping, true);
    assert.equal(result.invalidAfterBlur, true);
    assert.equal(result.toastText, "Эту вкладку нельзя открыть в Chrome");

    // Возвращаем корректный адрес.
    const restored = await runInPage(cdpManager, (url) => {
      const row = document.querySelector("#tabs-body tr");
      const input = row.querySelector(".url-input");
      input.focus();
      input.value = url;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.blur();
      return { invalid: input.classList.contains("is-invalid"), value: input.value };
    }, alphaUrl);
    assert.equal(restored.invalid, false);
    assert.equal(restored.value, alphaUrl);
    await waitFor(async () => (await readState()).sessions[0].tabs.some((tab) => tab.url === alphaUrl), {
      label: "возврат корректного URL"
    });
    state = await readState();
    firstSession = state.sessions[0];
  });

  await test("редактор: закрепление, добавление и удаление вкладок", async () => {
    const toggle = await runInPage(cdpManager, (url) => {
      const row = [...document.querySelectorAll("#tabs-body tr")].find(
        (item) => item.querySelector(".url-input").value === url
      );
      const pin = row.querySelector(".pin-input");
      pin.click();
      return { checked: pin.checked };
    }, deltaUrl);
    assert.equal(toggle.checked, true);
    await waitFor(
      async () =>
        (await readState()).sessions[0].tabs.find((tab) => tab.url === deltaUrl)?.pinned === true,
      { label: "сохранение закрепления" }
    );

    // Новая вкладка: URL без схемы, заголовок введён вручную.
    await runInPage(cdpManager, () => {
      document.getElementById("add-url").value = "example.org/path";
      document.getElementById("add-title").value = "Пример";
      document.getElementById("add-tab-form").requestSubmit();
    });
    await waitFor(async () => (await readState()).sessions[0].tabs.length === 5, {
      label: "добавление вкладки"
    });
    state = await readState();
    firstSession = state.sessions[0];
    const added = firstSession.tabs[4];
    assert.deepEqual(
      { url: added.url, title: added.title, pinned: added.pinned, groupId: added.groupId },
      { url: "https://example.org/path", title: "Пример", pinned: true, groupId: null },
      "новая вкладка закреплена по умолчанию, схема https подставлена"
    );
    let snap = await snapshotManager();
    assert.equal(snap.tabs.length, 5);
    assert.equal(snap.detailTabCount, "5");
    assert.equal(snap.tabs[4].url, "https://example.org/path");
    assert.equal(snap.tabs[4].pinned, true);
    assert.equal(snap.tabs[4].downDisabled, true);
    assert.equal(snap.tabs[4].upDisabled, false);
    assert.equal(await cdpManager.evaluate(`document.getElementById("add-url").value`), "");
    assert.equal(await cdpManager.evaluate(`document.getElementById("add-title").value`), "");

    // localhost без схемы получает http://, заголовок по умолчанию — хост.
    await runInPage(cdpManager, () => {
      document.getElementById("add-url").value = "localhost:8080/x";
      document.getElementById("add-tab-form").requestSubmit();
    });
    await waitFor(async () => (await readState()).sessions[0].tabs.length === 6, {
      label: "добавление localhost"
    });
    state = await readState();
    firstSession = state.sessions[0];
    const local = firstSession.tabs[5];
    assert.equal(local.url, "http://localhost:8080/x");
    assert.equal(local.title, "localhost");
    assert.equal(local.pinned, true);

    // Некорректный URL не добавляется.
    const before = await cdpManager.evaluate(`document.querySelectorAll("#tabs-body tr").length`);
    const rejected = await runInPage(cdpManager, async () => {
      document.getElementById("add-url").value = "javascript:alert(1)";
      document.getElementById("add-tab-form").requestSubmit();
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        toast: document.getElementById("toast")?.textContent,
        rows: document.querySelectorAll("#tabs-body tr").length,
        stillFocused: document.activeElement?.id
      };
    });
    assert.equal(rejected.toast, "Введите корректный http(s) или file URL");
    assert.equal(rejected.rows, before);
    assert.equal(rejected.stillFocused, "add-url");
    assert.equal((await readState()).sessions[0].tabs.length, 6);

    // Удаляем только что добавленную localhost-вкладку.
    const removed = await runInPage(cdpManager, () => {
      const row = [...document.querySelectorAll("#tabs-body tr")].find(
        (item) => item.querySelector(".url-input").value === "http://localhost:8080/x"
      );
      row.querySelector('[data-action="remove-tab"]').click();
      return document.querySelectorAll("#tabs-body tr").length;
    });
    assert.equal(removed, 5);
    await waitFor(async () => (await readState()).sessions[0].tabs.length === 5, {
      label: "удаление вкладки"
    });
    state = await readState();
    firstSession = state.sessions[0];
    assert.ok(!firstSession.tabs.some((tab) => tab.url === "http://localhost:8080/x"));
  });

  await test("редактор: перемещение вкладок и граничные кнопки", async () => {
    const before = (await readState()).sessions[0].tabs.map((tab) => tab.url);
    const result = await runInPage(cdpManager, async () => {
      const rows = () => [...document.querySelectorAll("#tabs-body tr")];
      const last = rows().at(-1);
      const clickedUrl = last.querySelector(".url-input").value;
      last.querySelector('[data-action="up"]').click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        clickedUrl,
        order: rows().map((row) => row.querySelector(".url-input").value),
        focused: document.activeElement?.value ?? null,
        firstUpDisabled: rows()[0].querySelector('[data-action="up"]').disabled,
        lastDownDisabled: rows().at(-1).querySelector('[data-action="down"]').disabled
      };
    });
    assert.equal(result.clickedUrl, "https://example.org/path");
    assert.equal(result.order[3], "https://example.org/path");
    assert.equal(result.order[4], deltaUrl);
    assert.equal(result.focused, "https://example.org/path", "фокус остаётся на перемещённой вкладке");
    await waitFor(
      async () => {
        const urls = (await readState()).sessions[0].tabs.map((tab) => tab.url);
        return urls[3] === "https://example.org/path" && urls[4] === deltaUrl;
      },
      { label: "сохранение нового порядка" }
    );
    assert.deepEqual(before.slice(0, 3), result.order.slice(0, 3));
    state = await readState();
    firstSession = state.sessions[0];
    // Перемещаем обратно вниз.
    await runInPage(cdpManager, () => {
      const row = [...document.querySelectorAll("#tabs-body tr")].find(
        (item) => item.querySelector(".url-input").value === "https://example.org/path"
      );
      row.querySelector('[data-action="down"]').click();
    });
    await waitFor(
      async () => {
        const urls = (await readState()).sessions[0].tabs.map((tab) => tab.url);
        return urls[3] === deltaUrl && urls[4] === "https://example.org/path";
      },
      { label: "перемещение вниз" }
    );
    state = await readState();
    firstSession = state.sessions[0];
    assert.deepEqual(
      firstSession.tabs.map((tab) => tab.url),
      [alphaUrl, "https://beta.example", `${base}/gamma`, deltaUrl, "https://example.org/path"]
    );
    assert.deepEqual(
      firstSession.tabs.map((tab) => tab.pinned),
      [true, false, false, true, true]
    );
  });

  await test("настройки: переключатели сохраняются и влияют на редактор", async () => {
    await runInPage(cdpManager, () => document.getElementById("open-settings").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === true`);
    const initial = await runInPage(cdpManager, () => ({
      mode: document.getElementById("setting-mode").value,
      pinned: document.getElementById("setting-pinned").checked,
      pinNew: document.getElementById("setting-pin-new").checked,
      groups: document.getElementById("setting-groups").checked,
      backup: document.getElementById("setting-backup").checked
    }));
    assert.deepEqual(initial, { mode: "replace", pinned: true, pinNew: true, groups: true, backup: true });

    // Выключаем «Закреплять новые вкладки».
    await runInPage(cdpManager, () => document.getElementById("setting-pin-new").click());
    await waitFor(
      async () => (await readState()).settings.pinNewTabs === false,
      { label: "сохранение настройки pinNewTabs" }
    );
    let stored = await readState();
    assert.equal(stored.settings.restorePinned, true);
    assert.equal(stored.settings.restoreGroups, true);
    assert.equal(stored.settings.backupBeforeReplace, true);
    assert.equal(stored.settings.defaultOpenMode, "replace");

    // Новая вкладка теперь не закрепляется.
    await runInPage(cdpManager, () => {
      document.getElementById("add-url").value = "example.net";
      document.getElementById("add-title").value = "Без закрепления";
      document.getElementById("add-tab-form").requestSubmit();
    });
    await waitFor(async () => (await readState()).sessions[0].tabs.length === 6, {
      label: "добавление незакреплённой вкладки"
    });
    stored = await readState();
    const unpinned = stored.sessions[0].tabs[5];
    assert.equal(unpinned.url, "https://example.net");
    assert.equal(unpinned.pinned, false);
    state = stored;
    firstSession = state.sessions[0];

    // Удаляем её и возвращаем настройку.
    await runInPage(cdpManager, () => {
      const row = [...document.querySelectorAll("#tabs-body tr")].find(
        (item) => item.querySelector(".url-input").value === "https://example.net"
      );
      row.querySelector('[data-action="remove-tab"]').click();
      document.getElementById("setting-pin-new").click();
    });
    await waitFor(async () => {
      const current = await readState();
      return current.settings.pinNewTabs === true && current.sessions[0].tabs.length === 5;
    }, { label: "возврат настройки pinNewTabs" });

    // Меняем режим по умолчанию и проверяем сохранение.
    await runInPage(cdpManager, () => {
      const select = document.getElementById("setting-mode");
      select.value = "append";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitFor(async () => (await readState()).settings.defaultOpenMode === "append", {
      label: "сохранение defaultOpenMode"
    });
    assert.equal(await cdpManager.evaluate(`document.getElementById("settings-dialog").open`), true);
    await runInPage(cdpManager, () => {
      const select = document.getElementById("setting-mode");
      select.value = "replace";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      document.getElementById("settings-done").click();
    });
    await waitFor(async () => (await readState()).settings.defaultOpenMode === "replace", {
      label: "возврат defaultOpenMode"
    });
    assert.equal(await cdpManager.evaluate(`document.getElementById("settings-dialog").open`), false);
    // Повторное открытие показывает сохранённые значения.
    await runInPage(cdpManager, () => document.getElementById("open-settings").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === true`);
    assert.equal(await cdpManager.evaluate(`document.getElementById("setting-mode").value`), "replace");
    assert.equal(await cdpManager.evaluate(`document.getElementById("setting-pin-new").checked`), true);
    await runInPage(cdpManager, () => document.getElementById("settings-done").click());
    state = await readState();
    firstSession = state.sessions[0];
  });

  await test("дублирование сессии с независимыми группами", async () => {
    state = await readState();
    const original = state.sessions[0];
    await runInPage(cdpManager, () => document.querySelector('[data-action="duplicate"]').click());
    await waitFor(async () => (await readState()).sessions.length === 2, { label: "дубликат в хранилище" });
    await pageReady(
      cdpManager,
      `document.querySelectorAll("#session-list .session-row").length === 2 && document.getElementById("toast")?.textContent === "Сессия дублирована"`
    );
    state = await readState();
    const copy = state.sessions[1];
    assert.equal(copy.name, "Рабочая сессия (копия)");
    assert.notEqual(copy.id, original.id);
    assert.equal(copy.system, false);
    assert.equal(copy.lastOpenedAt, null);
    assert.ok(copy.createdAt >= original.updatedAt);
    assert.equal(copy.tabs.length, original.tabs.length);
    assert.deepEqual(copy.groups.map((group) => ({ ...group, id: null })), original.groups.map((group) => ({ ...group, id: null })));
    assert.notEqual(copy.groups[0].id, original.groups[0].id, "идентификаторы групп переназначены");
    for (const [index, tab] of copy.tabs.entries()) {
      assert.deepEqual({ ...tab, groupId: null }, { ...original.tabs[index], groupId: null });
      if (original.tabs[index].groupId) {
        assert.equal(tab.groupId, copy.groups[0].id);
        assert.equal(original.tabs[index].groupId, original.groups[0].id);
      } else {
        assert.equal(tab.groupId, null);
      }
    }
    const snap = await snapshotManager();
    assert.equal(snap.rows.length, 2);
    assert.equal(snap.selectedId, copy.id);
    assert.equal(snap.name, "Рабочая сессия (копия)");
    assert.equal(snap.tabs.length, 5);
    assert.equal(snap.toast, "Сессия дублирована");
    assert.equal(snap.rows.find((row) => row.id === copy.id).active, true);
    assert.equal(snap.rows.find((row) => row.id === original.id).name, "Рабочая сессия");
    firstSession = state.sessions[0];
  });

  await test("экспорт JSON: только обычные сессии, без служебных полей-заглушек", async () => {
    const exported = await runInPage(cdpManager, async () => {
      window.__captured = {};
      URL.createObjectURL = (blob) => {
        window.__captured.blob = blob;
        return "blob:captured-for-test";
      };
      HTMLAnchorElement.prototype.click = function captureClick() {
        window.__captured.download = this.download;
      };
      document.getElementById("export-button").click();
      await new Promise((resolve) => setTimeout(resolve, 80));
      return {
        filename: window.__captured.download,
        text: await window.__captured.blob.text(),
        toast: document.getElementById("toast")?.textContent
      };
    });
    assert.match(exported.filename, /^tab-sessions-\d{4}-\d{2}-\d{2}\.json$/);
    const payload = JSON.parse(exported.text);
    assert.equal(payload.format, "tab-sessions");
    assert.equal(payload.version, 2);
    assert.ok(!Number.isNaN(Date.parse(payload.exportedAt)));
    assert.equal(payload.sessions.length, 2);
    assert.deepEqual(payload.sessions.map((session) => session.name), ["Рабочая сессия", "Рабочая сессия (копия)"]);
    assert.ok(payload.sessions.every((session) => session.system === false));
    assert.ok(!payload.sessions.some((session) => session.id === "__backup__"));
    assert.equal(exported.toast, "Экспортировано: 2 сессии");
  });
}

async function openTests() {
  const alphaUrl = `${base}/alpha`;
  const gammaUrl = `${base}/gamma`;
  const deltaUrl = `${base}/delta`;
  const exampleUrl = "https://example.org/path";
  const betaUrl = canonUrl("https://beta.example");
  const expectedOpened = [alphaUrl, betaUrl, gammaUrl, deltaUrl, exampleUrl].map(canonUrl).sort();
  let originalId;
  let copyId;

  await test("подготовка: выбор исходной сессии перед открытием", async () => {
    state = await readState();
    originalId = state.sessions.find((item) => item.name === "Рабочая сессия")?.id;
    copyId = state.sessions.find((item) => item.name === "Рабочая сессия (копия)")?.id;
    assert.ok(originalId && copyId);
    assert.equal(state.sessions.length, 2, "резервной копии ещё нет");
    const clicked = await runInPage(cdpManager, (id) => {
      const row = [...document.querySelectorAll(".session-row")].find((item) => item.dataset.id === id);
      row.click();
      return row.querySelector(".session-row-name").textContent;
    }, originalId);
    assert.equal(clicked, "Рабочая сессия");
    await pageReady(
      cdpManager,
      `document.getElementById("detail-name")?.value === "Рабочая сессия" && document.querySelectorAll("#tabs-body tr").length === 5`
    );
    firstSession = state.sessions.find((item) => item.id === originalId);
    assert.deepEqual(firstSession.tabs.map((tab) => tab.url), [
      alphaUrl,
      "https://beta.example",
      gammaUrl,
      deltaUrl,
      exampleUrl
    ]);
  });

  await test("«Добавить»: вкладки добавляются к текущим, закрепление и группа восстанавливаются", async () => {
    state = await readState();
    firstSession = state.sessions.find((item) => item.id === originalId);
    const beforeTabs = await tabsOf();
    const beforeIds = new Set(beforeTabs.map((tab) => tab.id));
    const beforeWindows = await windows();
    const openedBefore = firstSession.lastOpenedAt;
    const updatedBefore = firstSession.updatedAt;

    await runInPage(cdpManager, () => document.querySelector('[data-action="append"]').click());
    await waitFor(
      async () => {
        const stored = await readState();
        const target = stored.sessions.find((item) => item.id === originalId);
        return target?.lastOpenedAt && target.lastOpenedAt !== openedBefore;
      },
      { timeout: 30000, label: "lastOpenedAt после «Добавить»" }
    );
    await pageReady(cdpManager, `document.getElementById("toast")?.textContent === "Открыто: 5 вкладок"`);
    await waitFor(async () => (await tabsOf()).length === beforeTabs.length + 5, {
      timeout: 15000,
      label: "новые вкладки в окне"
    });
    await waitFor(
      async () =>
        (await tabsOf())
          .filter((tab) => !beforeIds.has(tab.id))
          .every((tab) => Boolean(tab.url)),
      { timeout: 20000, label: "URL новых вкладок заполнены" }
    );

    const afterTabs = await tabsOf();
    for (const tab of beforeTabs) {
      assert.ok(afterTabs.some((item) => item.id === tab.id), "существующие вкладки не закрываются в режиме «Добавить»");
    }
    const created = afterTabs.filter((tab) => !beforeIds.has(tab.id));
    assert.equal(created.length, 5);
    assert.deepEqual(
      created.map((tab) => canonUrl(tab.url)).sort(),
      expectedOpened
    );
    for (const tab of created) {
      const expected = firstSession.tabs.find((source) => {
        const normalized = source.url === `${base}/beta` ? "https://beta.example" : source.url;
        return canonUrl(normalized) === canonUrl(tab.url);
      });
      assert.ok(expected, `созданная вкладка ${tab.url} есть в сессии`);
      assert.equal(tab.pinned, expected.pinned, `закрепление ${tab.url}`);
    }
    const createdBeta = created.find((tab) => canonUrl(tab.url) === betaUrl);
    const createdGamma = created.find((tab) => canonUrl(tab.url) === canonUrl(gammaUrl));
    assert.ok(createdBeta.groupId >= 0, "новая вкладка beta в группе");
    assert.equal(createdBeta.groupId, createdGamma.groupId, "beta и gamma в одной восстановленной группе");
    assert.notEqual(createdBeta.groupId, groupId, "восстановленная группа — новая, исходная группа окна не тронута");
    for (const url of [alphaUrl, deltaUrl, exampleUrl]) {
      assert.equal(created.find((tab) => canonUrl(tab.url) === canonUrl(url)).groupId, -1, `${url} не в группе`);
    }
    const realGroup = await worker.evaluate(`(async () => chrome.tabGroups.get(${createdBeta.groupId}))()`);
    assert.equal(realGroup.title, "Работа");
    assert.equal(realGroup.color, "blue");
    assert.equal(realGroup.collapsed, false);

    const afterWindows = await windows();
    assert.deepEqual(
      afterWindows.map((win) => win.id).sort(),
      beforeWindows.map((win) => win.id).sort(),
      "режим «Добавить» не создаёт новых окон"
    );
    const stored = await readState();
    const target = stored.sessions.find((item) => item.id === originalId);
    const copy = stored.sessions.find((item) => item.id === copyId);
    assert.ok(target.lastOpenedAt > openedBefore);
    assert.equal(target.updatedAt, updatedBefore, "само открытие не меняет дату обновления состава");
    assert.equal(copy.lastOpenedAt, null);
    assert.equal(stored.sessions.some((item) => item.system), false, "при добавлении резервная копия не создаётся");
    assert.equal(stored.sessions.some((item) => item.id === "__backup__"), false);
    state = stored;
    firstSession = target;
  });

  await test("«В новом окне»: отдельное окно с вкладками, закреплением и группой", async () => {
    const beforeWindows = await windows();
    const oldWindowBefore = await tabsOf(windowId);
    const openedBefore = firstSession.lastOpenedAt;

    await runInPage(cdpManager, () => document.querySelector('[data-action="open-new"]').click());
    const newWindow = await waitFor(
      async () => {
        const list = await windows();
        return list.find((win) => !beforeWindows.some((old) => old.id === win.id));
      },
      { timeout: 30000, label: "новое окно" }
    );
    await waitFor(
      async () => {
        const tabs = await tabsOf(newWindow.id);
        return tabs.length === 5 && tabs.map((tab) => canonUrl(tab.url)).sort().join("|") === expectedOpened.join("|");
      },
      { timeout: 30000, label: "вкладки нового окна" }
    );
    await pageReady(cdpManager, `document.getElementById("toast")?.textContent === "Открыто: 5 вкладок"`);

    const newTabs = await tabsOf(newWindow.id);
    assert.deepEqual(
      newTabs.map((tab) => canonUrl(tab.url)).sort(),
      expectedOpened
    );
    const byUrl = Object.fromEntries(newTabs.map((tab) => [tab.url, tab]));
    assert.equal(byUrl[alphaUrl].pinned, true);
    assert.equal(byUrl[betaUrl].pinned, false);
    assert.equal(byUrl[gammaUrl].pinned, false);
    assert.equal(byUrl[deltaUrl].pinned, true);
    assert.equal(byUrl[exampleUrl].pinned, true);
    assert.equal(newTabs.filter((tab) => tab.active).length, 1);
    assert.equal(newTabs.find((tab) => tab.active).url, alphaUrl, "активна первая вкладка сессии");
    assert.ok(!newTabs.some((tab) => /^(about|chrome|chrome-extension):/.test(tab.url)), "стартовая служебная вкладка удалена");

    const newGroups = await groupsOf(newWindow.id);
    assert.equal(newGroups.length, 1);
    assert.equal(newGroups[0].title, "Работа");
    assert.equal(newGroups[0].color, "blue");
    assert.equal(newGroups[0].collapsed, false);
    assert.deepEqual(
      newTabs.filter((tab) => tab.groupId === newGroups[0].id).map((tab) => canonUrl(tab.url)).sort(),
      [betaUrl, canonUrl(gammaUrl)].sort()
    );
    assert.equal(newTabs.filter((tab) => tab.groupId >= 0).length, 2);

    const windowsNow = await windows();
    assert.equal(windowsNow.length, beforeWindows.length + 1);
    assert.equal(windowsNow.find((win) => win.id === newWindow.id).focused, true, "новое окно в фокусе");
    const oldWindowAfter = await tabsOf(windowId);
    assert.deepEqual(
      oldWindowAfter.map((tab) => tab.id),
      oldWindowBefore.map((tab) => tab.id),
      "старое окно не изменилось"
    );
    const stored = await readState();
    const target = stored.sessions.find((item) => item.id === originalId);
    assert.ok(target.lastOpenedAt > openedBefore);
    assert.equal(stored.sessions.some((item) => item.system), false, "новое окно не создаёт резервную копию");
    state = stored;
    firstSession = target;

    await worker.evaluate(`(async () => chrome.windows.remove(${newWindow.id}))()`);
    await waitFor(async () => (await windows()).length === beforeWindows.length, { label: "закрытие тестового окна" });
    await worker.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((item) => item.url.startsWith(${q(managerUrl)}));
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(${windowId}, { focused: true });
    })()`);
    await sleep(120);
  });

  // Данные для проверки замены и резервной копии.
  let beforeReplaceTabs;
  let beforeReplaceIds;
  let expectedBackup;
  let beforeReplaceGroups;
  let openedAtBeforeReplace;
  let backupSession;
  let reopenedManagerTabId;

  await test("«Открыть»: замена вкладок, резервная копия «Предыдущие вкладки»", async () => {
    // Ждём, пока все вкладки окна догрузят заголовки, чтобы снимок был стабильным.
    await waitFor(
      async () => (await tabsOf()).every((tab) => tab.status === "complete"),
      { timeout: 20000, label: "все вкладки окна загружены" }
    );
    beforeReplaceTabs = await tabsOf(windowId);
    beforeReplaceIds = new Set(beforeReplaceTabs.map((tab) => tab.id));
    beforeReplaceGroups = await groupsOf(windowId);
    const restricted =
      /^(chrome|chrome-extension|chrome-search|chrome-untrusted|chrome-native|devtools|edge|about|brave|opera|vivaldi|view-source):/i;
    expectedBackup = beforeReplaceTabs
      .filter((tab) => tab.url && !restricted.test(tab.url))
      .map((tab) => ({
        url: tab.url,
        title: tab.title || "",
        pinned: Boolean(tab.pinned),
        groupId: Number.isInteger(tab.groupId) && tab.groupId >= 0 ? `g_${tab.groupId}` : null
      }));
    assert.equal(expectedBackup.length, 9, "в окне 9 обычных вкладок перед заменой");
    const storedBefore = await readState();
    openedAtBeforeReplace = storedBefore.sessions.find((item) => item.id === originalId).lastOpenedAt;

    // Клик по «Открыть» запускает замену; вкладка менеджера закрывается —
    // это ожидаемое поведение, описанное в README.
    await runInPage(cdpManager, () => document.querySelector('[data-action="open"]').click());

    await waitFor(
      async () => {
        const stored = await readState();
        const target = stored?.sessions.find((item) => item.id === originalId);
        return (
          stored.sessions.some((item) => item.id === "__backup__") &&
          target.lastOpenedAt > openedAtBeforeReplace
        );
      },
      { timeout: 30000, label: "завершение замены и создание резервной копии" }
    );
    await waitFor(
      async () => {
        const tabs = await tabsOf(windowId).catch(() => []);
        return (
          tabs.length === 5 &&
          tabs.every((tab) => !beforeReplaceIds.has(tab.id)) &&
          tabs.map((tab) => canonUrl(tab.url)).sort().join("|") === expectedOpened.join("|")
        );
      },
      { timeout: 30000, label: "новые вкладки вместо старых" }
    );
    const stored = await readState();
    backupSession = stored.sessions.find((item) => item.id === "__backup__");
    assert.equal(backupSession.name, "Предыдущие вкладки");
    assert.equal(backupSession.system, true);
    assert.equal(backupSession.lastOpenedAt, null);
    assert.ok(backupSession.createdAt > openedAtBeforeReplace);
    assert.equal(backupSession.tabs.length, expectedBackup.length);
    for (const [index, expected] of expectedBackup.entries()) {
      const actual = backupSession.tabs[index];
      assert.equal(actual.url, expected.url, `URL в резервной копии №${index}`);
      assert.equal(actual.title, expected.title, `заголовок в резервной копии №${index}`);
      assert.equal(actual.pinned, expected.pinned, `закрепление в резервной копии №${index}`);
      assert.equal(actual.groupId, expected.groupId, `группа в резервной копии №${index}`);
    }
    const usedGroupIds = new Set(expectedBackup.map((tab) => tab.groupId).filter(Boolean));
    assert.equal(backupSession.groups.length, usedGroupIds.size);
    assert.equal(usedGroupIds.size, 2, "обе группы окна попали в резервную копию");
    for (const group of backupSession.groups) {
      assert.ok(usedGroupIds.has(group.id));
      const real = beforeReplaceGroups.find((item) => `g_${item.id}` === group.id);
      assert.ok(real);
      assert.equal(group.title, "Работа");
      assert.equal(group.color, "blue");
      assert.equal(group.collapsed, Boolean(real.collapsed));
    }
    const originalAfter = stored.sessions.find((item) => item.id === originalId);
    assert.ok(originalAfter.lastOpenedAt > openedAtBeforeReplace);
    assert.equal(stored.sessions.find((item) => item.id === copyId).lastOpenedAt, null);
    assert.equal(stored.sessions.length, 3);
    state = stored;
    firstSession = originalAfter;

    const tabsNow = await tabsOf(windowId);
    assert.equal(tabsNow.length, 5);
    assert.ok(tabsNow.every((tab) => !beforeReplaceIds.has(tab.id)), "все старые вкладки закрыты");
    assert.equal(await worker.evaluate(`(async () => (await chrome.tabs.query({})).some((tab) => tab.url.startsWith(${q(managerUrl)})))()`), false, "вкладка менеджера закрыта заменой");
    assert.deepEqual(
      tabsNow.map((tab) => canonUrl(tab.url)).sort(),
      expectedOpened
    );
    const byUrl = Object.fromEntries(tabsNow.map((tab) => [tab.url, tab]));
    assert.equal(byUrl[alphaUrl].pinned, true);
    assert.equal(byUrl[betaUrl].pinned, false);
    assert.equal(byUrl[gammaUrl].pinned, false);
    assert.equal(byUrl[deltaUrl].pinned, true);
    assert.equal(byUrl[exampleUrl].pinned, true);
    assert.equal(tabsNow.filter((tab) => tab.active).length, 1);
    assert.equal(tabsNow.find((tab) => tab.active).url, alphaUrl);
    const groupsNow = await groupsOf(windowId);
    assert.equal(groupsNow.length, 1);
    assert.equal(groupsNow[0].title, "Работа");
    assert.equal(groupsNow[0].color, "blue");
    assert.equal(groupsNow[0].collapsed, false);
    assert.deepEqual(
      tabsNow.filter((tab) => tab.groupId === groupsNow[0].id).map((tab) => canonUrl(tab.url)).sort(),
      [betaUrl, canonUrl(gammaUrl)].sort()
    );
    assert.equal(tabsNow.filter((tab) => tab.groupId >= 0).length, 2);
  });

  await test("после замены менеджер открывается снова и показывает резервную копию", async () => {
    const reopened = await openExtensionPage(managerUrl, { targetWindowId: windowId });
    reopenedManagerTabId = reopened.tabId;
    cdpManager = reopened.cdp;
    managerNew = cdpManager;
    await pageReady(
      cdpManager,
      `document.querySelectorAll("#session-list .session-row").length === 3 && document.querySelectorAll("#tabs-body tr").length === 5`
    );
    const snap = await snapshotManager();
    assert.deepEqual(
      snap.rows.map((row) => row.name),
      ["Предыдущие вкладки", "Рабочая сессия (копия)", "Рабочая сессия"],
      "резервная копия в списке первая, обычные сессии — по времени обновления"
    );
    assert.equal(snap.rows[0].system, true);
    assert.equal(snap.rows[0].active, false);
    assert.equal(snap.rows[0].count, String(backupSession.tabs.length));
    assert.match(snap.rows[0].tag, /резервная копия/);
    assert.equal(snap.rows[2].active, true, "после замены выбрана только что открытая сессия");
    assert.equal(snap.selectedId, originalId);
    assert.equal(snap.name, "Рабочая сессия");
    assert.equal(snap.hasSystemBadge, false);
    assert.equal(snap.count, "3");
    assert.match(snap.meta, /создана \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}/);
    assert.equal(await cdpManager.evaluate(`location.hash`), `#session=${encodeURIComponent(originalId)}`);
  });

  await test("редактор резервной копии: пометка «резервная копия», без «Перезаписать»", async () => {
    await runInPage(cdpManager, () => document.querySelector(".session-row.is-system").click());
    await pageReady(cdpManager, `document.getElementById("detail-name")?.value === "Предыдущие вкладки"`);
    const snap = await snapshotManager();
    assert.equal(snap.selectedId, "__backup__");
    assert.equal(snap.rows[0].active, true);
    assert.equal(snap.hasOverwrite, false, "системную копию нельзя перезаписать");
    assert.equal(snap.hasSystemBadge, true);
    assert.equal(snap.tabs.length, backupSession.tabs.length);
    assert.deepEqual(
      snap.tabs.map((row) => row.title),
      backupSession.tabs.map((tab) => tab.title),
      "таблица показывает содержимое резервной копии"
    );
    assert.equal(await cdpManager.evaluate(`location.hash`), "#session=__backup__");
    // Возвращаемся к обычной сессии.
    await runInPage(cdpManager, (id) => {
      [...document.querySelectorAll(".session-row")].find((row) => row.dataset.id === id).click();
    }, originalId);
    await pageReady(cdpManager, `document.getElementById("detail-name")?.value === "Рабочая сессия"`);
  });

  await test("экспорт не включает резервную копию", async () => {
    const exported = await runInPage(cdpManager, async () => {
      window.__captured = {};
      URL.createObjectURL = (blob) => {
        window.__captured.blob = blob;
        return "blob:captured-for-test";
      };
      HTMLAnchorElement.prototype.click = function captureClick() {
        window.__captured.download = this.download;
      };
      document.getElementById("export-all").click();
      await new Promise((resolve) => setTimeout(resolve, 80));
      return {
        filename: window.__captured.download,
        text: await window.__captured.blob.text(),
        toast: document.getElementById("toast")?.textContent
      };
    });
    assert.match(exported.filename, /^tab-sessions-\d{4}-\d{2}-\d{2}\.json$/);
    const payload = JSON.parse(exported.text);
    assert.equal(payload.sessions.length, 2, "резервная копия не экспортируется");
    assert.deepEqual(payload.sessions.map((session) => session.name), ["Рабочая сессия", "Рабочая сессия (копия)"]);
    assert.ok(!payload.sessions.some((session) => session.system || session.id === "__backup__"));
    assert.equal(exported.toast, "Экспортировано: 2 сессии");
  });
}

async function dataTests() {
  state = await readState();
  const originalId = state.sessions.find((item) => item.name === "Рабочая сессия").id;
  const copyId = state.sessions.find((item) => item.name === "Рабочая сессия (копия)").id;
  const alphaUrl = `${base}/alpha`;
  const gammaUrl = `${base}/gamma`;
  const deltaUrl = `${base}/delta`;
  const exampleUrl = "https://example.org/path";
  const betaUrl = canonUrl("https://beta.example");
  const expectedOpened = [alphaUrl, betaUrl, gammaUrl, deltaUrl, exampleUrl].map(canonUrl).sort();

  await test("настройки restorePinned=false и restoreGroups=false отключают восстановление", async () => {
    state = await readState();
    assert.deepEqual(state.settings, {
      defaultOpenMode: "replace",
      restorePinned: true,
      restoreGroups: true,
      backupBeforeReplace: true,
      pinNewTabs: true
    });
    const backupBefore = JSON.stringify(state.sessions.find((item) => item.id === "__backup__"));
    const beforeAll = await tabsOf();
    const beforeTabs = contentTabs(beforeAll);
    const beforeIds = new Set(beforeAll.map((tab) => tab.id));
    const beforeGroups = await groupsOf();
    assert.equal(beforeTabs.length, 5, "пять обычных вкладок + вкладка менеджера");
    const originalBefore = state.sessions.find((item) => item.id === originalId);
    const updatedBefore = originalBefore.updatedAt;

    await runInPage(cdpManager, () => document.getElementById("open-settings").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === true`);
    await runInPage(cdpManager, () => {
      document.getElementById("setting-pinned").click();
      document.getElementById("setting-groups").click();
    });
    await waitFor(async () => {
      const settings = (await readState()).settings;
      return settings.restorePinned === false && settings.restoreGroups === false;
    }, { label: "сохранение restorePinned/restoreGroups" });
    await runInPage(cdpManager, () => document.getElementById("settings-done").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === false`);

    await runInPage(cdpManager, () => document.querySelector('[data-action="append"]').click());
    await waitFor(
      async () => {
        const stored = await readState();
        const target = stored.sessions.find((item) => item.id === originalId);
        return target.lastOpenedAt > originalBefore.lastOpenedAt;
      },
      { timeout: 30000, label: "открытие с отключённым восстановлением" }
    );
    await waitFor(
      async () => {
        const tabs = await tabsOf();
        const created = tabs.filter((tab) => !beforeIds.has(tab.id));
        return (
          tabs.length === beforeAll.length + 5 &&
          created.length === 5 &&
          created.every((tab) => Boolean(tab.url)) &&
          created.map((tab) => canonUrl(tab.url)).sort().join("|") === expectedOpened.join("|")
        );
      },
      { timeout: 20000, label: "новые вкладки без закрепления и групп" }
    );
    const afterTabs = await tabsOf();
    const created = afterTabs.filter((tab) => !beforeIds.has(tab.id));
    assert.ok(beforeAll.every((old) => afterTabs.some((tab) => tab.id === old.id)), "старые вкладки и менеджер остались");
    assert.equal(created.length, 5);
    assert.ok(created.every((tab) => tab.pinned === false), "restorePinned=false: ни одна вкладка не закреплена");
    assert.ok(created.every((tab) => tab.groupId === -1), "restoreGroups=false: вкладки не добавлены в группы");
    const afterGroups = await groupsOf();
    assert.deepEqual(afterGroups.map((group) => group.id), beforeGroups.map((group) => group.id), "существующие группы окна не изменены");
    const stored = await readState();
    const backupAfter = JSON.stringify(stored.sessions.find((item) => item.id === "__backup__"));
    assert.equal(backupAfter, backupBefore, "режим «Добавить» не трогает резервную копию");
    assert.equal(stored.sessions.find((item) => item.id === originalId).updatedAt, updatedBefore);

    // Возвращаем настройки.
    await runInPage(cdpManager, () => document.getElementById("open-settings").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === true`);
    await runInPage(cdpManager, () => {
      document.getElementById("setting-pinned").click();
      document.getElementById("setting-groups").click();
    });
    await waitFor(async () => {
      const settings = (await readState()).settings;
      return settings.restorePinned === true && settings.restoreGroups === true;
    }, { label: "возврат restorePinned/restoreGroups" });
    await runInPage(cdpManager, () => document.getElementById("settings-done").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === false`);
    state = await readState();
  });

  await test("backupBeforeReplace=false: замена без обновления резервной копии", async () => {
    state = await readState();
    const originalBefore = state.sessions.find((item) => item.id === originalId);
    const backupBefore = JSON.stringify(state.sessions.find((item) => item.id === "__backup__"));
    const beforeTabs = await tabsOf();
    const beforeIds = new Set(beforeTabs.map((tab) => tab.id));
    assert.equal(contentTabs(beforeTabs).length, 10, "десять обычных вкладок перед заменой");

    await runInPage(cdpManager, () => document.getElementById("open-settings").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === true`);
    assert.equal(await cdpManager.evaluate(`document.getElementById("setting-backup").checked`), true);
    await runInPage(cdpManager, () => document.getElementById("setting-backup").click());
    await waitFor(async () => (await readState()).settings.backupBeforeReplace === false, {
      label: "сохранение backupBeforeReplace=false"
    });
    await runInPage(cdpManager, () => document.getElementById("settings-done").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === false`);

    await runInPage(cdpManager, () => document.querySelector('[data-action="open"]').click());
    await waitFor(
      async () => {
        const stored = await readState();
        const target = stored.sessions.find((item) => item.id === originalId);
        return target.lastOpenedAt > originalBefore.lastOpenedAt;
      },
      { timeout: 30000, label: "замена без резервной копии" }
    );
    await waitFor(
      async () => {
        const tabs = await tabsOf(windowId).catch(() => []);
        return (
          tabs.length === 5 &&
          tabs.every((tab) => !beforeIds.has(tab.id)) &&
          tabs.every((tab) => Boolean(tab.url)) &&
          tabs.map((tab) => canonUrl(tab.url)).sort().join("|") === expectedOpened.join("|")
        );
      },
      { timeout: 30000, label: "новые вкладки после замены без бэкапа" }
    );
    const stored = await readState();
    assert.equal(stored.sessions.length, 3);
    assert.equal(stored.settings.backupBeforeReplace, false);
    assert.equal(
      JSON.stringify(stored.sessions.find((item) => item.id === "__backup__")),
      backupBefore,
      "резервная копия осталась прежней"
    );
    assert.equal(stored.sessions.filter((item) => item.system).length, 1);
    const tabsNow = await tabsOf(windowId);
    assert.deepEqual(tabsNow.map((tab) => canonUrl(tab.url)).sort(), expectedOpened);
    const byUrl = Object.fromEntries(tabsNow.map((tab) => [tab.url, tab]));
    assert.equal(byUrl[alphaUrl].pinned, true, " restorePinned снова включён");
    assert.equal(byUrl[deltaUrl].pinned, true);
    assert.equal(byUrl[exampleUrl].pinned, true);
    const groupsNow = await groupsOf();
    assert.equal(groupsNow.length, 1);
    assert.equal(groupsNow[0].title, "Работа");
    assert.deepEqual(
      tabsNow.filter((tab) => tab.groupId === groupsNow[0].id).map((tab) => canonUrl(tab.url)).sort(),
      [betaUrl, canonUrl(gammaUrl)].sort()
    );

    const reopened = await openExtensionPage(managerUrl, { targetWindowId: windowId });
    cdpManager = reopened.cdp;
    managerNew = cdpManager;
    await pageReady(
      cdpManager,
      `document.querySelectorAll("#session-list .session-row").length === 3 && document.getElementById("detail-name")?.value === "Рабочая сессия"`
    );
    await runInPage(cdpManager, () => document.getElementById("open-settings").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === true`);
    assert.equal(await cdpManager.evaluate(`document.getElementById("setting-backup").checked`), false);
    await runInPage(cdpManager, () => document.getElementById("setting-backup").click());
    await waitFor(async () => (await readState()).settings.backupBeforeReplace === true, {
      label: "возврат backupBeforeReplace=true"
    });
    await runInPage(cdpManager, () => document.getElementById("settings-done").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === false`);
    state = await readState();
  });

  await test("popup: список сессий, режим открытия по умолчанию «Добавить»", async () => {
    state = await readState();
    const originalBefore = state.sessions.find((item) => item.id === originalId);
    const backupBefore = JSON.stringify(state.sessions.find((item) => item.id === "__backup__"));
    assert.equal(state.sessions.find((item) => item.id === "__backup__").tabs.length, 9);
    const beforeTabs = await tabsOf();
    const beforeIds = new Set(beforeTabs.map((tab) => tab.id));
    const beforeGroups = await groupsOf();
    assert.equal(contentTabs(beforeTabs).length, 5, "пять обычных вкладок + менеджер");

    await runInPage(cdpManager, () => document.getElementById("open-settings").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === true`);
    await runInPage(cdpManager, () => {
      const select = document.getElementById("setting-mode");
      select.value = "append";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitFor(async () => (await readState()).settings.defaultOpenMode === "append", {
      label: "defaultOpenMode=append"
    });
    await runInPage(cdpManager, () => document.getElementById("settings-done").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === false`);

    const popupHandle = await openExtensionPage(popupUrl, { targetWindowId: windowId });
    popup = popupHandle.cdp;
    await pageReady(
      popup,
      `document.getElementById("tab-count")?.textContent === "5 вкладок" && document.querySelectorAll(".session-item").length === 3`
    );
    assert.equal(await popup.evaluate(`document.getElementById("session-total").textContent`), "3 сессии");
    const rows = await runInPage(popup, () =>
      [...document.querySelectorAll(".session-item")].map((row) => ({
        id: row.dataset.id,
        name: row.querySelector(".session-name").textContent,
        meta: row.querySelector(".session-meta").textContent,
        system: row.classList.contains("is-system"),
        title: row.title,
        avatarIcon: Boolean(row.querySelector(".session-avatar svg"))
      }))
    );
    assert.deepEqual(
      rows.map((row) => row.name),
      ["Предыдущие вкладки", "Рабочая сессия (копия)", "Рабочая сессия"]
    );
    assert.deepEqual(rows.map((row) => row.system), [true, false, false]);
    assert.match(rows[0].meta, /^9 вкладок · обновлена \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/);
    assert.match(rows[1].meta, /^5 вкладок · сохранена \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/);
    assert.match(rows[2].meta, /^5 вкладок · сохранена \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/);
    assert.match(rows[0].title, /Резервная копия/);
    assert.equal(rows[0].avatarIcon, true);
    assert.equal(rows[1].avatarIcon, false);
    assert.equal(rows[1].id, copyId);
    assert.equal(rows[2].id, originalId);

    // Клик по строке использует настройку «Добавить к текущим».
    await runInPage(popup, (id) => {
      [...document.querySelectorAll(".session-item")].find((row) => row.dataset.id === id).click();
    }, originalId);
    await waitFor(
      async () => {
        const stored = await readState();
        const target = stored.sessions.find((item) => item.id === originalId);
        return target.lastOpenedAt > originalBefore.lastOpenedAt;
      },
      { timeout: 30000, label: "открытие сессии из popup" }
    );
    await waitFor(
      async () => {
        const tabs = await tabsOf();
        const created = tabs.filter((tab) => !beforeIds.has(tab.id));
        return (
          tabs.length === beforeTabs.length + 5 &&
          created.length === 5 &&
          created.every((tab) => Boolean(tab.url)) &&
          created.map((tab) => canonUrl(tab.url)).sort().join("|") === expectedOpened.join("|")
        );
      },
      { timeout: 20000, label: "вкладки, добавленные из popup" }
    );
    const afterTabs = await tabsOf();
    assert.ok(beforeTabs.every((old) => afterTabs.some((tab) => tab.id === old.id)), "popup добавил вкладки, не закрывая старые");
    const created = afterTabs.filter((tab) => !beforeIds.has(tab.id));
    const createdByUrl = Object.fromEntries(created.map((tab) => [canonUrl(tab.url), tab]));
    assert.equal(createdByUrl[canonUrl(alphaUrl)].pinned, true);
    assert.equal(createdByUrl[betaUrl].pinned, false);
    assert.equal(createdByUrl[canonUrl(gammaUrl)].pinned, false);
    assert.equal(createdByUrl[canonUrl(deltaUrl)].pinned, true);
    assert.equal(createdByUrl[canonUrl(exampleUrl)].pinned, true);
    const createdBeta = createdByUrl[betaUrl];
    assert.ok(createdBeta.groupId >= 0);
    assert.equal(createdBeta.groupId, createdByUrl[canonUrl(gammaUrl)].groupId);
    assert.ok(!beforeGroups.some((group) => group.id === createdBeta.groupId));
    const createdGroup = await worker.evaluate(`(async () => chrome.tabGroups.get(${createdBeta.groupId}))()`);
    assert.equal(createdGroup.title, "Работа");
    assert.equal(createdGroup.color, "blue");
    assert.equal(createdGroup.collapsed, false);
    const stored = await readState();
    assert.equal(stored.sessions.length, 3);
    assert.equal(JSON.stringify(stored.sessions.find((item) => item.id === "__backup__")), backupBefore);
    assert.equal(stored.sessions.filter((item) => item.system).length, 1);

    // popup закрылся после успешного открытия.
    await waitFor(
      async () =>
        !(await chrome.listTargets()).some((item) => item.type === "page" && item.url === popupUrl),
      { timeout: 8000, label: "закрытие popup" }
    );
    popup.close();
    popup = null;

    // Возвращаем фокус менеджеру и режим по умолчанию.
    await worker.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({ windowId: ${windowId} });
      const tab = tabs.find((item) => item.url.startsWith(${q(managerUrl)}));
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(${windowId}, { focused: true });
    })()`);
    await sleep(150);
    await runInPage(cdpManager, () => document.getElementById("open-settings").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === true`);
    assert.equal(await cdpManager.evaluate(`document.getElementById("setting-mode").value`), "append");
    await runInPage(cdpManager, () => {
      const select = document.getElementById("setting-mode");
      select.value = "replace";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitFor(async () => (await readState()).settings.defaultOpenMode === "replace", {
      label: "возврат defaultOpenMode=replace"
    });
    await runInPage(cdpManager, () => document.getElementById("settings-done").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === false`);
    state = await readState();
  });

  let importedFirst;
  let importedSecond;

  await test("импорт JSON добавляет сессии, переназначает id и сохраняет группы", async () => {
    state = await readState();
    assert.equal(state.sessions.length, 3);
    const importPayload = {
      format: "tab-sessions",
      version: 2,
      sessions: [
        {
          id: "same-id",
          name: "Импорт: работа",
          createdAt: 1700000000000,
          updatedAt: 1700000001000,
          lastOpenedAt: 999999,
          system: true,
          tabs: [
            { url: "https://imported.example/one", title: "Импорт URL", pinned: true, groupId: "imp-group" },
            { url: "https://imported.example/two", title: "Вторая импорт", pinned: false, groupId: "imp-group" }
          ],
          groups: [{ id: "imp-group", title: "Импорт-группа", color: "green", collapsed: true }]
        },
        {
          id: "same-id",
          name: "Вторая импорт",
          createdAt: 1700000002000,
          updatedAt: 1700000003000,
          tabs: [{ url: "https://third.example/", title: "Third" }],
          groups: []
        }
      ]
    };
    const response = await runInPage(cdpManager, async (text) => {
      window.__confirms = [];
      window.confirm = (message) => {
        window.__confirms.push(message);
        return true;
      };
      const file = new File([text], "import.json", { type: "application/json" });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const input = document.getElementById("import-file");
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { confirms: window.__confirms.slice() };
    }, JSON.stringify(importPayload));
    await waitFor(async () => (await readState()).sessions.length === 5, { label: "импортированные сессии в хранилище" });
    await pageReady(cdpManager, `document.querySelectorAll(".session-row").length === 5 && document.getElementById("toast")?.textContent === "Импортировано: 2 сессии"`);
    assert.match(response.confirms[0], /^Добавить 2 сессии к текущим\?/);
    state = await readState();
    assert.equal(state.sessions.length, 5);
    importedFirst = state.sessions[3];
    importedSecond = state.sessions[4];
    assert.notEqual(importedFirst.id, "same-id");
    assert.notEqual(importedSecond.id, "same-id");
    assert.notEqual(importedFirst.id, importedSecond.id);
    assert.notEqual(importedFirst.id, originalId);
    assert.equal(importedFirst.name, "Импорт: работа");
    assert.equal(importedFirst.createdAt, 1700000000000);
    assert.equal(importedFirst.updatedAt, 1700000001000);
    assert.equal(importedFirst.lastOpenedAt, null);
    assert.equal(importedFirst.system, false, "импорт не создаёт системных сессий");
    assert.equal(importedFirst.tabs.length, 2);
    assert.deepEqual(
      importedFirst.tabs.map(({ url, title, pinned, groupId }) => ({ url, title, pinned, groupId })),
      [
        { url: "https://imported.example/one", title: "Импорт URL", pinned: true, groupId: "imp-group" },
        { url: "https://imported.example/two", title: "Вторая импорт", pinned: false, groupId: "imp-group" }
      ]
    );
    assert.deepEqual(importedFirst.groups, [
      { id: "imp-group", title: "Импорт-группа", color: "green", collapsed: true }
    ]);
    assert.equal(importedSecond.name, "Вторая импорт");
    assert.equal(importedSecond.createdAt, 1700000002000);
    assert.equal(importedSecond.updatedAt, 1700000003000);
    assert.equal(importedSecond.lastOpenedAt, null);
    assert.equal(importedSecond.system, false);
    assert.deepEqual(importedSecond.tabs.map((tab) => tab.url), ["https://third.example/"]);
    assert.deepEqual(importedSecond.groups, []);
    assert.equal(state.sessions[0].name, "Рабочая сессия", "существующие сессии остались на месте");
    assert.equal(state.sessions[1].name, "Рабочая сессия (копия)");
    assert.equal(state.sessions[2].id, "__backup__");

    const snap = await snapshotManager();
    assert.equal(snap.count, "5");
    assert.equal(snap.rows.length, 5);
    assert.equal(snap.selectedId, importedFirst.id, "после импорта выбрана первая импортированная сессия");
    assert.equal(snap.name, "Импорт: работа");
    assert.equal(snap.hasSystemBadge, false);
    assert.equal(snap.hasOverwrite, true);
    assert.deepEqual(snap.tabs.map((row) => ({ title: row.title, url: row.url, pinned: row.pinned })), [
      { title: "Импорт URL", url: "https://imported.example/one", pinned: true },
      { title: "Вторая импорт", url: "https://imported.example/two", pinned: false }
    ]);
    assert.equal(snap.tabs[1].pinned, false);
    assert.equal(snap.tabs[1].invalid, false);
    assert.equal(snap.toast, "Импортировано: 2 сессии");
  });

  await test("импорт некорректного файла показывает ошибку и ничего не меняет", async () => {
    const before = await readState();
    const result = await runInPage(cdpManager, async () => {
      const file = new File(['{"foo": 1}'], "bad.json", { type: "application/json" });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const input = document.getElementById("import-file");
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      return {
        toast: document.getElementById("toast")?.textContent,
        errorClass: document.getElementById("toast")?.classList.contains("is-error"),
        rows: document.querySelectorAll(".session-row").length
      };
    });
    assert.equal(result.toast, "Неверный формат файла");
    assert.equal(result.errorClass, true);
    assert.equal(result.rows, 5);
    const after = await readState();
    assert.deepEqual(after.sessions.map((item) => item.id), before.sessions.map((item) => item.id));
  });

  await test("удаление выбранной сессии и возврат выбора", async () => {
    await runInPage(cdpManager, () => document.querySelector('[data-action="delete"]').click());
    await waitFor(async () => (await readState()).sessions.length === 4, { label: "удаление импортированной сессии" });
    await pageReady(cdpManager, `document.querySelectorAll(".session-row").length === 4 && document.getElementById("toast")?.textContent === "Сессия удалена"`);
    state = await readState();
    assert.ok(!state.sessions.some((item) => item.id === importedFirst.id));
    assert.ok(state.sessions.some((item) => item.id === importedSecond.id));
    let snap = await snapshotManager();
    assert.equal(snap.rows.length, 4);
    assert.equal(snap.selectedId, originalId, "после удаления открывается следующая доступная сессия");
    assert.equal(snap.name, "Рабочая сессия");
    const confirms = await cdpManager.evaluate(`window.__confirms.slice()`);
    assert.ok(confirms.some((message) => message.includes("Удалить сессию «Импорт: работа»?")), "перед удалением спрашивается подтверждение");

    // Удаляем вторую импортированную.
    await runInPage(cdpManager, (id) => {
      [...document.querySelectorAll(".session-row")].find((row) => row.dataset.id === id).click();
    }, importedSecond.id);
    await pageReady(cdpManager, `document.getElementById("detail-name")?.value === "Вторая импорт"`);
    await runInPage(cdpManager, () => document.querySelector('[data-action="delete"]').click());
    await waitFor(async () => (await readState()).sessions.length === 3, { label: "удаление второй импортированной" });
    await pageReady(cdpManager, `document.querySelectorAll(".session-row").length === 3`);
    state = await readState();
    assert.deepEqual(state.sessions.map((item) => item.name), ["Рабочая сессия", "Рабочая сессия (копия)", "Предыдущие вкладки"]);
    snap = await snapshotManager();
    assert.equal(snap.selectedId, originalId);
    assert.equal(snap.name, "Рабочая сессия");
    assert.equal(snap.rows.length, 3);
  });

  await test("«Удалить всё» очищает все сессии и резервную копию, сохраняя настройки", async () => {
    const before = await readState();
    assert.equal(before.sessions.length, 3);
    assert.ok(before.sessions.some((item) => item.id === "__backup__"));
    await runInPage(cdpManager, () => document.getElementById("open-settings").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === true`);
    await runInPage(cdpManager, () => document.getElementById("delete-all").click());
    await waitFor(async () => (await readState()).sessions.length === 0, { label: "полное удаление сессий" });
    await pageReady(
      cdpManager,
      `document.querySelectorAll(".session-row").length === 0 && document.getElementById("toast")?.textContent === "Все сессии удалены"`
    );
    const snap = await snapshotManager();
    assert.equal(snap.count, "0");
    assert.equal(snap.rows.length, 0);
    assert.equal(snap.sidebarEmpty, "Пока нет сессий");
    assert.equal(snap.emptyTitle, "Выберите сессию");
    assert.equal(snap.name, null);
    assert.equal(snap.tabs.length, 0);
    assert.equal(await cdpManager.evaluate(`location.hash`), "");
    const stored = await readState();
    assert.deepEqual(stored.sessions, []);
    assert.deepEqual(stored.settings, {
      defaultOpenMode: "replace",
      restorePinned: true,
      restoreGroups: true,
      backupBeforeReplace: true,
      pinNewTabs: true
    });
    const confirms = await cdpManager.evaluate(`window.__confirms.slice()`);
    assert.ok(confirms.includes("Удалить все сессии? Действие нельзя отменить."));
    assert.equal(await cdpManager.evaluate(`document.getElementById("settings-dialog").open`), true, "диалог настроек остаётся открытым");
    await runInPage(cdpManager, () => document.getElementById("settings-done").click());
    await pageReady(cdpManager, `document.getElementById("settings-dialog").open === false`);
  });
}

async function finalTests() {
  const etaUrl = `${base}/eta`;
  let created;
  let sessionId;

  await test("«Сохранить вкладки» в менеджере создаёт «Сессию 1» из текущего окна", async () => {
    const before = await readState();
    assert.equal(before.sessions.length, 0, "после «Удалить всё» хранилище пустое");
    await waitFor(async () => (await tabsOf(windowId)).every((tab) => tab.status === "complete"), {
      timeout: 20000,
      label: "готовность вкладок окна"
    });
    const actualTabs = contentTabs(await tabsOf(windowId));
    const actualAll = await tabsOf(windowId);
    const actualGroups = await groupsOf(windowId);
    assert.equal(actualTabs.length, 10);
    assert.ok(actualGroups.length >= 1, "в окне есть группы вкладок");

    await runInPage(cdpManager, () => document.getElementById("new-session").click());
    await waitFor(async () => (await readState()).sessions.length === 1, {
      timeout: 20000,
      label: "новая сессия из менеджера"
    });
    await pageReady(
      cdpManager,
      `document.getElementById("toast")?.textContent === "Сохранено: 10 вкладок" && document.getElementById("detail-name")?.value === "Сессия 1"`
    );
    const stored = await readState();
    created = stored.sessions[0];
    sessionId = created.id;
    assert.equal(created.name, "Сессия 1");
    assert.equal(created.system, false);
    assert.equal(created.lastOpenedAt, null);
    assert.equal(created.updatedAt, created.createdAt);
    assert.equal(created.tabs.length, actualTabs.length);
    assert.deepEqual(
      created.tabs.map(({ url, title, pinned }) => ({ url, title, pinned })),
      actualTabs.map(({ url, title, pinned }) => ({ url, title: title || "", pinned: Boolean(pinned) })),
      "сохранены URL, заголовки и закрепление в порядке вкладок окна"
    );
    assert.equal(created.groups.length, actualGroups.length);
    const expectedGroups = actualGroups
      .map((group) => ({
        id: `g_${group.id}`,
        title: group.title || "",
        color: group.color,
        collapsed: Boolean(group.collapsed)
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual([...created.groups].sort((a, b) => a.id.localeCompare(b.id)), expectedGroups);
    for (const [index, tab] of actualTabs.entries()) {
      assert.equal(
        created.tabs[index].groupId,
        tab.groupId >= 0 ? `g_${tab.groupId}` : null,
        `группа вкладки №${index}`
      );
    }
    assert.equal(actualAll.some((tab) => tab.url.startsWith("chrome-extension://") && !created.tabs.some((saved) => saved.url === tab.url)), true, "вкладка менеджера не попала в сессию");

    const snap = await snapshotManager();
    assert.equal(snap.count, "1");
    assert.equal(snap.rows.length, 1);
    assert.equal(snap.rows[0].name, "Сессия 1");
    assert.equal(snap.rows[0].count, "10");
    assert.equal(snap.rows[0].active, true);
    assert.equal(snap.selectedId, created.id);
    assert.equal(snap.name, "Сессия 1");
    assert.equal(snap.tabs.length, 10);
    assert.equal(snap.detailTabCount, "10");
    assert.equal(snap.hasOverwrite, true);
    assert.equal(snap.toast, "Сохранено: 10 вкладок");
    state = stored;
  });

  let updatedAfterOverwrite;
  await test("«Перезаписать» заменяет состав выбранной сессии текущими вкладками", async () => {
    const before = (await readState()).sessions[0];
    assert.ok(before);
    await worker.evaluate(`(async () => (await chrome.tabs.create({ windowId: ${windowId}, url: ${q(etaUrl)}, active: false })).id)()`);
    await waitFor(
      async () => {
        const tabs = await tabsOf(windowId);
        const tab = tabs.find((item) => canonUrl(item.url) === canonUrl(etaUrl));
        return tab && tab.status === "complete" && tab.title === "Eta Page";
      },
      { timeout: 20000, label: "новая вкладка eta" }
    );
    const actualTabs = contentTabs(await tabsOf(windowId));
    const actualGroups = await groupsOf(windowId);
    assert.equal(actualTabs.length, 11);
    const confirmsBefore = (await cdpManager.evaluate(`window.__confirms?.length ?? 0`)) || 0;

    await runInPage(cdpManager, () => document.querySelector('[data-action="overwrite"]').click());
    await waitFor(
      async () => {
        const stored = await readState();
        return stored.sessions[0]?.tabs.length === 11 && stored.sessions[0].updatedAt > before.updatedAt;
      },
      { timeout: 15000, label: "перезапись сессии" }
    );
    await pageReady(cdpManager, `document.getElementById("toast")?.textContent === "Сессия обновлена: 11 вкладок"`);
    const stored = await readState();
    assert.equal(stored.sessions.length, 1);
    const updated = stored.sessions[0];
    updatedAfterOverwrite = updated.updatedAt;
    assert.equal(updated.id, before.id);
    assert.equal(updated.name, before.name);
    assert.equal(updated.createdAt, before.createdAt);
    assert.ok(updated.updatedAt > before.updatedAt);
    assert.equal(updated.tabs.length, 11);
    assert.ok(updated.tabs.some((tab) => canonUrl(tab.url) === canonUrl(etaUrl)));
    assert.deepEqual(
      updated.tabs.map(({ url, title, pinned }) => ({ url, title, pinned })),
      actualTabs.map(({ url, title, pinned }) => ({ url, title: title || "", pinned: Boolean(pinned) }))
    );
    assert.equal(updated.groups.length, actualGroups.length);
    for (const [index, tab] of actualTabs.entries()) {
      assert.equal(updated.tabs[index].groupId, tab.groupId >= 0 ? `g_${tab.groupId}` : null);
    }
    const confirms = await cdpManager.evaluate(`window.__confirms.slice(${confirmsBefore})`);
    assert.ok(confirms.some((message) => message.includes("Заменить состав сессии «Сессия 1» текущими вкладками?")), "перезапись спрашивает подтверждение");
    const snap = await snapshotManager();
    assert.equal(snap.name, "Сессия 1");
    assert.equal(snap.tabs.length, 11);
    assert.equal(snap.detailTabCount, "11");
    assert.equal(snap.toast, "Сессия обновлена: 11 вкладок");
    assert.equal(await cdpManager.evaluate(`location.hash`), `#session=${encodeURIComponent(before.id)}`);
    state = stored;
  });

  await test("двойной клик по названию в списке включает переименование", async () => {
    const result = await runInPage(cdpManager, async () => {
      const name = document.querySelector(".session-row-name");
      name.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, view: window }));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const active = document.activeElement;
      const value = { id: active?.id, start: active?.selectionStart, end: active?.selectionEnd, length: active?.value?.length };
      active?.blur();
      return value;
    });
    assert.equal(result.id, "detail-name");
    assert.equal(result.start, 0);
    assert.equal(result.end, result.length);
    assert.equal(result.length, "Сессия 1".length);
    await sleep(120);
    assert.equal((await readState()).sessions[0].name, "Сессия 1", "двойной клик сам по себе не меняет название");
  });

  await test("несколько групп: названия, цвета и свёрнутость сохраняются и восстанавливаются", async () => {
    const actualGroups = await groupsOf(windowId);
    assert.ok(actualGroups.length >= 2, "в окне минимум две группы");
    const [firstGroup, secondGroup] = actualGroups;
    await worker.evaluate(`(async () => {
      await chrome.tabGroups.update(${firstGroup.id}, { title: "Красная группа", color: "red", collapsed: true });
      await chrome.tabGroups.update(${secondGroup.id}, { title: "Фиолетовая", color: "purple", collapsed: false });
    })()`);
    await waitFor(
      async () => {
        const groups = await groupsOf(windowId);
        return (
          groups.find((group) => group.id === firstGroup.id)?.collapsed === true &&
          groups.find((group) => group.id === firstGroup.id)?.color === "red" &&
          groups.find((group) => group.id === secondGroup.id)?.color === "purple"
        );
      },
      { label: "изменение метаданных групп" }
    );
    const before = (await readState()).sessions[0];
    await runInPage(cdpManager, () => document.querySelector('[data-action="overwrite"]').click());
    await waitFor(
      async () => (await readState()).sessions[0]?.updatedAt > before.updatedAt,
      { timeout: 15000, label: "перезапись с новыми метаданными групп" }
    );
    await pageReady(cdpManager, `document.getElementById("toast")?.textContent === "Сессия обновлена: 11 вкладок"`);
    const stored = await readState();
    const saved = stored.sessions[0];
    assert.equal(saved.groups.length, actualGroups.length);
    const firstMeta = saved.groups.find((group) => group.id === `g_${firstGroup.id}`);
    const secondMeta = saved.groups.find((group) => group.id === `g_${secondGroup.id}`);
    assert.deepEqual(firstMeta, { id: `g_${firstGroup.id}`, title: "Красная группа", color: "red", collapsed: true });
    assert.deepEqual(secondMeta, { id: `g_${secondGroup.id}`, title: "Фиолетовая", color: "purple", collapsed: false });
    updatedAfterOverwrite = saved.updatedAt;
    state = stored;
  });

  await test("«В новом окне» восстанавливает все группы/закрепления и выбирает первую вкладку", async () => {
    const before = (await readState()).sessions[0];
    assert.equal(before.tabs.length, 11);
    const windowsBefore = await windows();
    await runInPage(cdpManager, () => document.querySelector('[data-action="open-new"]').click());
    const newWindow = await waitFor(
      async () => (await windows()).find((win) => !windowsBefore.some((old) => old.id === win.id)),
      { timeout: 30000, label: "новое окно с несколькими группами" }
    );
    const expectedUrls = before.tabs.map((tab) => canonUrl(tab.url)).sort();
    await waitFor(
      async () => {
        const tabs = await tabsOf(newWindow.id).catch(() => []);
        return tabs.length === expectedUrls.length && tabs.every((tab) => Boolean(tab.url)) && tabs.map((tab) => canonUrl(tab.url)).sort().join("|") === expectedUrls.join("|");
      },
      { timeout: 30000, label: "вкладки нового окна с группами" }
    );
    await pageReady(cdpManager, `document.getElementById("toast")?.textContent === "Открыто: 11 вкладок"`);
    const newTabs = await tabsOf(newWindow.id);
    assert.equal(newTabs.length, 11);

    // Количество закреплённых вкладок для каждого URL совпадает с сессией.
    const summarize = (tabs) => {
      const map = {};
      for (const tab of tabs) {
        const key = canonUrl(tab.url);
        map[key] ||= { total: 0, pinned: 0 };
        map[key].total += 1;
        if (tab.pinned) map[key].pinned += 1;
      }
      return map;
    };
    assert.deepEqual(summarize(newTabs), summarize(before.tabs));

    const newGroups = await groupsOf(newWindow.id);
    assert.equal(newGroups.length, 2, "обе группы восстановлены");
    const byTitle = Object.fromEntries(newGroups.map((group) => [group.title, group]));
    assert.ok(byTitle["Красная группа"], "группа с названием восстановлена");
    assert.ok(byTitle["Фиолетовая"], "вторая группа с названием восстановлена");
    assert.equal(byTitle["Красная группа"].color, "red");
    assert.equal(byTitle["Красная группа"].collapsed, true, "свёрнутость группы восстановлена");
    assert.equal(byTitle["Фиолетовая"].color, "purple");
    assert.equal(byTitle["Фиолетовая"].collapsed, false);
    for (const group of newGroups) {
      const members = newTabs.filter((tab) => tab.groupId === group.id);
      const source = before.groups.find((item) => item.title === group.title);
      assert.ok(source);
      const expectedCount = before.tabs.filter((tab) => tab.groupId === source.id).length;
      assert.equal(members.length, expectedCount, `состав группы «${group.title}»`);
      assert.ok(members.every((tab) => tab.pinned === false), "в группах только незакреплённые вкладки");
    }
    assert.equal(newTabs.filter((tab) => tab.groupId >= 0).length, before.tabs.filter((tab) => tab.groupId).length);
    assert.ok(!newTabs.some((tab) => /^(about|chrome|chrome-extension):/.test(tab.url)), "служебных вкладок нет");

    const active = newTabs.filter((tab) => tab.active);
    assert.equal(active.length, 1);
    assert.equal(canonUrl(active[0].url), canonUrl(before.tabs[0].url), "активна первая вкладка сессии");
    const stored = await readState();
    const target = stored.sessions[0];
    assert.equal(stored.sessions.length, 1, "новое окно не создаёт новых сессий");
    assert.ok(target.lastOpenedAt > 0);
    assert.equal(target.updatedAt, before.updatedAt, "состав и дата обновления не меняются при открытии");
    assert.equal(stored.sessions.some((item) => item.system), false, "режим нового окна не создаёт резервную копию");
    state = stored;

    await worker.evaluate(`(async () => chrome.windows.remove(${newWindow.id}))()`);
    await waitFor(async () => (await windows()).length === windowsBefore.length, { label: "закрытие тестового окна" });
    await worker.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({ windowId: ${windowId} });
      const tab = tabs.find((item) => item.url.startsWith(${q(managerUrl)}));
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(${windowId}, { focused: true });
    })()`);
    await sleep(120);
  });
}

console.log(`\nИтого: ${passed} успешно, ${failures.length} с ошибками.`);
if (failures.length) {
  console.log("Проваленные проверки:");
  for (const failure of failures) console.log(" -", failure.name, "::", failure.error.stack || failure.error);
  process.exitCode = 1;
}
