# UPGRADING — 升級、回退與 Codex 版本更新

## 原則

- 所有依賴（base image 以 digest、Node 26.13.1、`@openai/codex`、npm 套件以 lockfile）都固定版本；容器啟動時**不會**下載任何東西。
- App 版本號（`config.yaml` 的 `version`）變更，Supervisor 才會重建映像。

## 一般升級（App 新版本）

1. HA：設定 → 系統 → 備份 → 建立**部分備份**，只勾 HA Chat Agent。
2. 把新的 `ha_chat_agent/` 複製到 `/addons/`，App 商店 → 檢查更新 → 更新。
3. 看 App 日誌，應有：
   - `AppArmor: main=... (enforce) agent=...//hca_agent (enforce) enforced=true`
   - `mcp: connected to ha-mcp ...`
   - `codex: app-server initialized`
   - 開始第一段對話後：`MCP server hca: ready`
4. 在面板送「檢查設定」快捷鍵，應出現 `ha_get_system_health` 或 `ha_config_check` 工具卡且結果為通過。

## 回退

還原第 1 步的部分備份（只選本 App）。會回到舊版本映像與舊資料（對話、還原點、快捷鍵）。ChatGPT 憑證不在備份內，若已登出需重新登入。

## 更新 Codex 版本（維護者）

1. `cd ha_chat_agent && npm install --save-exact --ignore-scripts @openai/codex@<新版本>`
2. `node node_modules/@openai/codex-<平台>/vendor/*/bin/codex features list`：確認 `server/src/engine/codexEngine.ts` 的 `LOCKDOWN` 內每個 feature 名稱仍存在；新增的工具類 feature 也要加入關閉清單。
3. `npm test`；以 `dev/` 的本機腳本確認 `thread/start` 沒有 `configWarning`（未知設定）、`mcpServer/startupStatus/updated` 為 `ready`。
4. 版本號遞增，部署到測試機，確認日誌 `enforced=true` 並實測：讀取設定、preview、write_validate（需人工核准）、影片附件。
5. 再部署到正式環境。

## 更新 HA-MCP

HA-MCP 升級後工具定義可能改變。App 會比對每個工具的 schema 雜湊，變更的工具在使用前會強制出現確認卡；在 **M** 面板檢視「工具定義已變更」清單，確認無誤後按「接受新的工具定義」。新出現、不在政策表中的工具一律封鎖。

## 更新 base image / Node

修改 `Dockerfile` 的 `BUILD_FROM`、`NODE_IMAGE`（含 digest），CI 會為 amd64 與 aarch64 建置並在映像內執行 `codex --version`、`ffmpeg -version`。AppArmor profile 若因新 base image 的路徑變更而擋到啟動，日誌會出現 `Permission denied`；修正 `apparmor.txt` 後再部署。
