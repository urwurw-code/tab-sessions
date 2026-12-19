# Проверки Tab Sessions

Папка `tests` не участвует в работе расширения: Chrome загружает только файлы, указанные в `manifest.json`. Тесты запускаются из корня проекта.

Требуются Node.js 22+ (встроенные `fetch` и `WebSocket`) и Chromium / Chrome for Testing. Обычный Google Chrome последних версий может игнорировать `--load-extension`; путь к подходящему браузеру можно задать переменной `CHROME_PATH`.

```powershell
node tests/store.test.mjs   # 17 модульных проверок lib/store.js, Chrome не нужен
node tests/e2e.mjs          # 32 сценария в настоящем headless Chromium
node tests/race.mjs         # 3 проверки совместного редактирования и дат
```

```powershell
# если браузер установлен в нестандартное место
$env:CHROME_PATH = "C:\path\to\chrome.exe"
```

`e2e.mjs` и `race.mjs` сами запускают браузер с временным профилем и локальным HTTP-сервером, а в конце закрывают их. Проверяются манифест и service worker, сохранение обычных/закреплённых/сгруппированных вкладок, поиск, редактор, автосохранение, настройки, все три режима открытия, восстановление групп (цвет, название, свёрнутость), резервная копия, дублирование, экспорт/импорт JSON, удаление и popup.

`store.test.mjs` можно запускать и на Linux/macOS, и на Windows. Для `e2e.mjs` / `race.mjs` на Windows по умолчанию ищется Chromium в `%LOCALAPPDATA%\Chromium\Application\chrome.exe`.
