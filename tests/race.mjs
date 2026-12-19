// Проверка совместного редактирования: правка в редакторе не должна
// теряться, если в это время другой контекст расширения сохраняет данные.
// Запуск: node tests/race.mjs
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, startStaticServer, sleep, waitFor, Cdp } from "./cdp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "tabSessions.v2";
const server = await startStaticServer({
  "/alpha": { title: "Alpha Page" },
  "/beta": { title: "Beta Page" },
  "/gamma": { title: "Gamma Page" }
});
const base = server.base;
const chromium =
  process.env.CHROME_PATH ||
  (process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA || "", "Chromium", "Application", "chrome.exe")
    : "chromium");
const chrome = await launchChrome({ extensionDir: root, chromePath: chromium, extraArgs: ["--no-sandbox"] });
const q = (value) => JSON.stringify(value);
let passed = 0;
const failures = [];
const test = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
};

let worker;
let manager;
let cdp;
let extId;
let managerUrl;
let windowId;

async function readState() {
  return worker.evaluate(`(async () => (await chrome.storage.local.get(${q(KEY)}))[${q(KEY)}] ?? null)()`);
}

async function runInPage(fn, ...args) {
  return cdp.evaluate(`(async () => await ((${fn.toString()})(${args.map(q).join(", ")})))()`);
}

async function pageReady(expression) {
  return waitFor(() => cdp.evaluate(`(() => { try { return Boolean(${expression}); } catch { return false; } })()`), { label: expression });
}

try {
  const managerTarget = await waitFor(
    async () => (await chrome.listTargets()).find((item) => item.type === "page" && item.url.includes("/sessions.html")),
    { timeout: 20000, label: "менеджер" }
  );
  extId = new URL(managerTarget.url).host;
  managerUrl = `chrome-extension://${extId}/sessions.html`;
  const popupUrl = `chrome-extension://${extId}/popup.html`;
  const workerTarget = await waitFor(
    async () => (await chrome.listTargets()).find((item) => item.type === "service_worker" && item.url === `chrome-extension://${extId}/background.js`),
    { label: "service worker" }
  );
  worker = await new Cdp(workerTarget.webSocketDebuggerUrl).connect();
  cdp = await new Cdp(managerTarget.webSocketDebuggerUrl).connect();

  // Окно: менеджер + обычная вкладка + вторая обычная вкладка.
  const setup = await worker.evaluate(`(async () => {
    const tabs = await chrome.tabs.query({});
    const manager = tabs.find((tab) => tab.url.startsWith(${q(managerUrl)}));
    await chrome.tabs.update(manager.id, { active: true });
    const alpha = await chrome.tabs.create({ windowId: manager.windowId, url: ${q(base + "/alpha")}, active: false });
    await chrome.tabs.create({ windowId: manager.windowId, url: ${q(base + "/beta")}, active: false });
    return { windowId: manager.windowId, alphaId: alpha.id };
  })()`);
  windowId = setup.windowId;
  await waitFor(
    async () => (await worker.evaluate(`(async () => {
      const pages = (await chrome.tabs.query({ windowId: ${windowId} })).filter((tab) => tab.url.startsWith(${q(base)}));
      return pages.length === 2 && pages.every((tab) => tab.title && tab.status === "complete");
    })()`)),
    { label: "страницы загружены" }
  );

  await runInPage(() => document.getElementById("new-session").click());
  await waitFor(async () => (await readState())?.sessions?.length === 1, { label: "исходная сессия" });
  let original;
  await waitFor(async () => {
    const stored = await readState();
    original = stored?.sessions?.[0];
    return original?.tabs?.length === 2;
  }, { label: "исходная сессия с двумя вкладками" });
  await pageReady(`document.querySelectorAll("#tabs-body tr").length === 2`);

  /** Пишет в хранилище так же, как фоновый процесс: добавляет новую сессию. */
  async function externalSave(name) {
    return worker.evaluate(`(async () => {
      const key = ${q(KEY)};
      const raw = (await chrome.storage.local.get(key))[key];
      const now = Date.now();
      raw.sessions.unshift({
        id: "external_" + now, name: ${q(name)}, createdAt: now, updatedAt: now,
        lastOpenedAt: null, system: false,
        tabs: [{ url: ${q(base + "/gamma")}, title: "Gamma Page", favIconUrl: "", pinned: false, groupId: null }],
        groups: []
      });
      await chrome.storage.local.set({ [key]: raw });
      return now;
    })()`);
  }

  await test("внешнее сохранение во время набора не откатывает правку заголовка вкладки", async () => {
    await runInPage(() => {
      const input = document.querySelector("#tabs-body tr .title-input");
      input.focus();
      input.value = "Правка пользователя";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Внешняя запись происходит, пока 350-мс таймер автосохранения ещё не сработал.
    await externalSave("Внешняя сессия");
    await sleep(900);
    const stored = await readState();
    const edited = stored.sessions.find((session) => session.id === original.id);
    const external = stored.sessions.find((session) => session.name === "Внешняя сессия");
    assert.ok(external, "внешняя сессия сохранилась");
    assert.equal(edited.tabs[0].title, "Правка пользователя", "правка заголовка не потеряна");
    const domValue = await cdp.evaluate(`document.querySelector("#tabs-body tr .title-input").value`);
    assert.equal(domValue, "Правка пользователя", "интерфейс не откатил введённый текст");
  });

  await test("внешнее переименование другой сессии во время набора не теряет ни одну правку", async () => {
    // Вторая обычная сессия, чтобы правки шли в разные записи.
    await cdp.evaluate(`document.getElementById("new-session").click()`);
    await waitFor(async () => (await readState()).sessions.length === 3, { label: "вторая обычная сессия" });
    const state = await readState();
    const external = state.sessions.find((session) => session.name === "Внешняя сессия");
    // В менеджере выбираем внешнюю сессию и переименовываем её.
    await runInPage((id) => {
      [...document.querySelectorAll(".session-row")].find((row) => row.dataset.id === id).click();
    }, external.id);
    await pageReady(`document.getElementById("detail-name")?.value === "Внешняя сессия"`);
    await runInPage(() => {
      const input = document.getElementById("detail-name");
      input.focus();
      input.value = "Переименована пользователем";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Пока идёт задержка автосохранения, фон обновляет lastOpenedAt/добавляет данные.
    await worker.evaluate(`(async () => {
      const key = ${q(KEY)};
      const raw = (await chrome.storage.local.get(key))[key];
      const other = raw.sessions.find((session) => session.id === ${q(original.id)});
      other.lastOpenedAt = Date.now();
      raw.sessions.push({ id: "external_two", name: "Ещё одна внешняя", createdAt: Date.now(), updatedAt: Date.now(), lastOpenedAt: null, system: false, tabs: [], groups: [] });
      await chrome.storage.local.set({ [key]: raw });
    })()`);
    await sleep(900);
    const stored = await readState();
    assert.equal(stored.sessions.find((session) => session.id === external.id).name, "Переименована пользователем");
    assert.ok(stored.sessions.some((session) => session.id === "external_two"), "внешнее добавление не потеряно");
    assert.ok(stored.sessions.find((session) => session.id === original.id).lastOpenedAt > 0, "внешнее служебное поле сохранено");
    assert.equal(await cdp.evaluate(`document.getElementById("detail-name").value`), "Переименована пользователем");
  });

  await test("после правки дата обновления в интерфейсе совпадает с сохранённой", async () => {
    // Состарим дату в хранилище, чтобы разница была видна в пределах минуты.
    await worker.evaluate(`(async () => {
      const key = ${q(KEY)};
      const raw = (await chrome.storage.local.get(key))[key];
      const target = raw.sessions.find((session) => session.id === ${q(original.id)});
      target.updatedAt = Date.now() - 3 * 24 * 60 * 60 * 1000;
      await chrome.storage.local.set({ [key]: raw });
    })()`);
    await waitFor(async () => (await readState()).sessions.find((session) => session.id === original.id).updatedAt < Date.now() - 86400000, { label: "старая дата" });
    await sleep(150);
    await runInPage((id) => {
      [...document.querySelectorAll(".session-row")].find((row) => row.dataset.id === id).click();
    }, original.id);
    await waitFor(
      async () =>
        (await cdp.evaluate(`document.querySelector("#tabs-body tr .title-input")?.value`)) ===
        "Правка пользователя",
      { label: "выбрана исходная сессия после старения даты" }
    );
    const oldDetailMeta = await cdp.evaluate(`document.getElementById("detail-meta").textContent`);
    await runInPage(() => {
      const input = document.querySelector("#tabs-body tr .title-input");
      input.focus();
      input.value = "Правка пользователя 2";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await waitFor(async () => (await readState()).sessions.find((session) => session.id === original.id).tabs[0].title === "Правка пользователя 2", { label: "сохранение правки" });
    const stored = await readState();
    const updatedAt = stored.sessions.find((session) => session.id === original.id).updatedAt;
    assert.ok(updatedAt > Date.now() - 60000);
    const detailMeta = await cdp.evaluate(`document.getElementById("detail-meta").textContent`);
    assert.notEqual(detailMeta, oldDetailMeta, "дата обновления в шапке обновилась");
    const formatted = new Intl.DateTimeFormat("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(updatedAt));
    assert.ok(detailMeta.includes(formatted), `в шапке актуальная дата ${formatted}: ${detailMeta}`);
    const row = await runInPage((id) => {
      const element = [...document.querySelectorAll(".session-row")].find((item) => item.dataset.id === id);
      return { meta: element.querySelector(".session-row-meta").textContent, index: [...element.parentElement.children].indexOf(element) };
    }, original.id);
    assert.ok(row.meta.includes(formatted), `в списке актуальная дата: ${row.meta}`);
    assert.equal(row.index, 0, "обновлённая сессия поднялась в начало списка");
  });
} catch (error) {
  console.error("НЕОБРАБОТАННАЯ ОШИБКА:", error);
  failures.push({ name: "необработанная ошибка", error });
} finally {
  for (const client of [cdp, worker]) {
    try {
      client?.close();
    } catch {}
  }
  await chrome.close();
  await server.close();
}

console.log(`\nИтого: ${passed} успешно, ${failures.length} с ошибками.`);
for (const failure of failures) console.log(" -", failure.name, "::", failure.error.message);
if (failures.length) process.exitCode = 1;
