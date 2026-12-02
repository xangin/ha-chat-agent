# HA Chat Agent

手機優先、在 Home Assistant 側欄使用的 AI 助理 App。在 App 內執行官方、未修改的 **OpenAI Codex**（`codex app-server`，用你的 ChatGPT 帳號登入），透過你已安裝的 **[HA-MCP](https://github.com/homeassistant-ai/ha-mcp)** 查詢與控制設備、修改 YAML 設定、讀日誌與除錯。

> 本專案與 OpenAI、Home Assistant 無關，也未獲其背書。

[![Open your Home Assistant instance and show the add app repository dialog with a specific repository URL pre-filled.](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fxangin%2Fha-chat-agent)

## 功能

- 側欄聊天（Ingress），手機版面；背景執行，鎖屏後回來會補上內容。
- 對話模式：⚡ 自動、⏩ 略過、✋ 核准、📝 規劃；高風險操作跳確認卡。
- 設定檔修改：預覽 diff → 寫入 → 真實 HA 設定檢查 → 失敗自動還原；還原點可在面板查看與還原。
- 照片與影片（ffmpeg 抽影格）、快捷鍵、每對話模型與推理強度、AI 自動命名對話。
- 額度與用量 MQTT sensor、只在你不在畫面上時才發的 HA 通知。
- 安全：Codex 的 shell／檔案／瀏覽器等內建工具全關，只能呼叫 App 的受控工具；AppArmor 強制模式；讀不到 `secrets.yaml`、`.storage` 與 App 設定。

## 安裝

1. 設定 → 應用程式 → 商店 → ⋮ → 存放庫，加入 `https://github.com/xangin/ha-chat-agent`。
2. 安裝 **HA Chat Agent**（預先建好的 amd64／aarch64 映像，從 GHCR 下載）。
3. 設定 `auth_mode: chatgpt` 與 `mcp_url`（HA-MCP 的秘密網址），啟動後在面板登入 ChatGPT。

詳細說明見 [ha_chat_agent/DOCS.md](ha_chat_agent/DOCS.md)。

## 文件

| 文件 | 內容 |
|---|---|
| [ha_chat_agent/DOCS.md](ha_chat_agent/DOCS.md) | 使用說明 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架構 |
| [docs/SECURITY.md](docs/SECURITY.md) | 威脅模型與安全設計 |
| [docs/UPGRADING.md](docs/UPGRADING.md) | 升級、回退、Codex 版本更新 |
| [docs/dashboard-native.yaml](docs/dashboard-native.yaml)、[docs/dashboard-mushroom.yaml](docs/dashboard-mushroom.yaml) | 額度儀表板範例 |
| [ha_chat_agent/CHANGELOG.md](ha_chat_agent/CHANGELOG.md) | 版本紀錄 |

## 開發

```bash
cd ha_chat_agent
npm ci
npm run typecheck && npm test
npm run build:web   # web/dist 隨程式碼一起提交
```

發布：更新 `config.yaml` 的 `version` 並推送後，手動執行 GitHub Actions「Publish prebuilt App image」，會建置、測試並推送 `ghcr.io/xangin/ha-chat-agent:<version>`（amd64 + aarch64）。

## 授權

MIT
