// Минимальный CDP-клиент для e2e-проверки расширения в настоящем Chrome.
// Использует только встроенные модули Node.js 22 (fetch, WebSocket).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener("close", () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error("CDP connection closed"));
      }
      this.pending.clear();
    });
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
        else resolve(message.result);
      }
    });
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", () => reject(new Error(`CDP connect failed: ${this.url}`)), { once: true });
    });
    return this;
  }

  send(method, params = {}, { timeout = 30000 } = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, timeout);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const result = await this.send(
      "Runtime.evaluate",
      { expression, awaitPromise, returnByValue: true, userGesture: true },
      { timeout: 15000 }
    );
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(
        `Evaluation failed: ${details.exception?.description || details.text || "unknown error"}`
      );
    }
    return result.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

export async function waitFor(fn, { timeout = 15000, interval = 100, label = "condition" } = {}) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

export function startStaticServer(routes = {}) {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      const pathname = new URL(request.url, "http://localhost").pathname;
      const route = routes[pathname] || routes.default;
      if (!route) {
        response.writeHead(404, { "content-type": "text/html; charset=utf-8" });
        response.end("<title>Not found</title><h1>404</h1>");
        return;
      }
      response.writeHead(200, { "content-type": route.type || "text/html; charset=utf-8" });
      response.end(route.body ?? `<title>${route.title || pathname}</title><h1>${pathname}</h1>`);
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

export async function launchChrome({ extensionDir, extraArgs = [], chromePath: requestedPath = null }) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "tab-sessions-cdp-"));
  const chromePath =
    requestedPath ||
    process.env.CHROME_PATH ||
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-crash-reporter",
    "--disable-breakpad",
    "--noerrdialogs",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--metrics-recording-only",
    "--password-store=basic",
    "--use-mock-keychain",
    `--user-data-dir=${profileDir}`,
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
    "--remote-debugging-port=0",
    ...extraArgs,
    "about:blank"
  ];
  // В песочнице DSH у дочерних процессов не может быть piped stdio,
  // поэтому вывод Chrome пишем в файл профиля.
  const logFile = path.join(profileDir, "chrome-output.log");
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(chromePath, args, {
    stdio: ["ignore", logFd, logFd],
    windowsHide: true
  });
  const readLog = () => {
    try {
      return fs.readFileSync(logFile, "utf8");
    } catch {
      return "";
    }
  };

  const portFile = path.join(profileDir, "DevToolsActivePort");
  const port = await waitFor(
    () => {
      if (child.exitCode !== null) throw new Error(`Chrome exited early: ${readLog().slice(-2000)}`);
      if (!fs.existsSync(portFile)) return null;
      const [value] = fs.readFileSync(portFile, "utf8").split(/\r?\n/);
      return Number(value) || null;
    },
    { timeout: 20000, label: "DevToolsActivePort" }
  );

  const listTargets = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    return response.json();
  };

  const connectTarget = async (predicate, { timeout = 15000, label = "target" } = {}) => {
    const target = await waitFor(
      async () => (await listTargets()).find(predicate),
      { timeout, label }
    );
    const cdp = await new Cdp(target.webSocketDebuggerUrl).connect();
    return { target, cdp };
  };

  const close = async () => {
    try {
      const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      const browser = await new Cdp(version.webSocketDebuggerUrl).connect();
      await browser.send("Browser.close").catch(() => {});
      browser.close();
    } catch {
      // ignore
    }
    await waitFor(() => child.exitCode !== null, { timeout: 8000, label: "Chrome exit" }).catch(
      () => {}
    );
    if (child.exitCode === null) child.kill();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(300);
      }
    }
  };

  return { child, port, profileDir, listTargets, connectTarget, close, getStderr: readLog };
}
