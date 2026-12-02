# ARCHITECTURE — HA Chat Agent（v3，Codex 引擎，2026-11-30）

> v1/v2 以 Claude Code 為引擎；決策 D8 改為官方 OpenAI Codex（原因：Claude Code Linux binary 需要 SSE4.2，在 Proxmox `kvm64` 虛擬 CPU 的測試機上無法執行）。本文件描述目前實作。

## 1. 設計原則

- **使用者只要做兩件事**：在 App 設定貼上 HA-MCP 秘密網址（`mcp_url`）、在面板用裝置碼登入 ChatGPT。沒有另外的服務、沒有額外帳號。
- **官方、未修改的 Codex**（`@openai/codex` 0.172.0 的 `codex app-server`），以 JSON-RPC over stdio 驅動。
- **HA 設定檔直接讀寫**（決策 D3），但由 App 自己的程式執行，不經 Codex 的 shell。HA-MCP 只負責設定檢查、reload、控制、trace、log 等 HA 端操作。
- **強制政策在程式碼裡**，不是靠提示詞：工具分級、核准卡、設定檢查、還原、AppArmor。

## 2. 系統圖

```text
手機 Companion App / 瀏覽器
        │  HA Ingress（只接受 172.30.32.2 + X-Remote-User-*）
        ▼
┌──────────────── HA Chat Agent App（一個容器、一個 Node 26 程序）────────────────┐
│ Web UI (Preact)  ⇄  REST + WebSocket（CSRF、一次性 ticket、seq 補送）           │
│                                                                                │
│ SessionManager ── 事件庫 SQLite (WAL, seq) ── 背景執行，與瀏覽器脫鉤            │
│      │                                                                         │
│      ▼ JSON-RPC (stdio)                                                         │
│ codex app-server ──────────── AppArmor 子 profile `hca_agent`（enforce）       │
│   (shell / patch / browser / plugins 全關)                                      │
│      │ MCP (Streamable HTTP, 127.0.0.1, 每個 session 一個隨機路徑)               │
│      ▼                                                                         │
│ 內建工具伺服器（程式中稱 broker，同一個 Node 程序內）                              │
│   ├─ 政策 R/C/W/H/X、核准卡、session 授權、維護模式白名單、audit                │
│   ├─ 設定檔工具 config_list/read/search/edit/restore（/homeassistant）          │
│   │     路徑政策、preview / write_validate / apply_reload、自動還原、checkpoint │
│   └─ HA-MCP client ── 秘密網址只存在這裡 ──────────────┐                         │
│ MQTT 發布器（額度 sensor）、HA 持久通知、上傳 + ffmpeg 抽影格                    │
└───────────────────────────────────────────────────────┼────────────────────────┘
                                                        ▼
                                 使用者既有的 HA-MCP App（81f33d0f-ha-mcp:9583）
                                                        ▼
                                                 Home Assistant Core
```

「內建工具伺服器」不是另一個服務，只是 App 內的一個 MCP 端點，讓 Codex 能呼叫受政策控管的工具；使用者不需要設定它。

## 3. App 權限（config.yaml）

| 項目 | 值 | 原因 |
|---|---|---|
| `ingress` / `panel_admin` / `ingress_stream` | true | 側欄面板、僅管理員；串流 |
| ports | 無 | 不對外開 port |
| `map` | `homeassistant_config` 可寫 | D3：直接讀寫設定檔（由政策層把關） |
| `services` | `mqtt:want` | 額度 sensor 使用既有 Mosquitto |
| `homeassistant_api` / `hassio_api` / `host_network` / `full_access` | 不使用 | 最小權限；HA 操作全部經 HA-MCP |
| `apparmor` | 自訂 profile，enforce | 見 §5 |
| `backup_exclude` | `home/.codex/auth.json`、log、uploads、workspaces | 備份不含 ChatGPT 憑證 |

## 4. Codex 設定（每個 thread）

- `approvalPolicy: untrusted`、`sandbox: read-only`、`web_search: disabled`。
- 關閉 Codex 內建工具：`features.shell_tool / unified_exec / apps / plugins / browser_use / in_app_browser / computer_use / image_generation / multi_agent / goals / hooks / view_image / ...` = false（`LOCKDOWN`，server/src/engine/codexEngine.ts）。
- `mcp_servers.hca.url = http://127.0.0.1:<port>/mcp/<48 位隨機 hex>`，只有這一個 MCP server；Codex 從不知道 HA-MCP 的網址。
- Codex 發出的任何核准請求（指令、檔案修改、權限、其他 MCP）一律拒絕並列在對話中；唯一例外是 Codex 詢問是否呼叫我們自己的 `hca` 工具（政策層會再自行判斷）。
- 模型與 reasoning effort 存在每個 session，於下一次 `turn/start` 生效。
- 子程序環境沒有 `SUPERVISOR_TOKEN`、API Key 或 `OPENAI_BASE_URL`。

## 5. 秘密保護

| 層 | 內容 |
|---|---|
| 不給工具 | Codex 沒有 shell / 檔案工具；設定檔只能經 `config_*` 工具 |
| 路徑政策（程式） | 拒絕 `secrets.yaml`、`.storage/**`、`.cloud`、`.git`、資料庫、金鑰、`.env`、credentials、log、`sensitive_paths`；解析 symlink 後必須仍在設定資料夾內；只寫 YAML/Jinja/文字 |
| 內容遮蔽 | `password:`、`token:`、`api_key:` 等行內值遮成 `<redacted>`（`!secret` 不變）；API Key、JWT、Bearer、MCP 秘密路徑全面 redact |
| AppArmor（enforce） | Codex 子 profile 不能讀 `/homeassistant/**`、`/data/options.json`、`/data/app/**`、`/proc/*/environ`，也不能執行 `/bin`、`/usr/bin`；啟動時以 `hca-probe` 自我檢查並寫入日誌 |

## 6. 設定修改三模式

| 模式 | 寫入 | HA config check | reload | 失敗時 |
|---|---|---|---|---|
| `preview` | 否 | YAML 語法檢查 | 否 | — |
| `write_validate` | 是（核准後） | 是（HA Core 真實檢查） | **永不**；同一 turn 內之後的 reload / restart / 控制也被擋 | 自動還原並再檢查 |
| `apply_reload` | 是（核准後） | 是 | 通過才 `ha_reload_core(最小 target)` | 自動還原、不 reload |

共同：`expected_sha256` 樂觀鎖（讀取時的雜湊）、核准等待期間被改動 → 拒絕；寫入前建立 checkpoint（`/data/checkpoints`，不在 HA 設定資料夾內）；原子寫入（暫存檔 + fsync + rename，保留權限）；所有設定變更序列化；變更摘要卡（檔案、檢查結果、是否 reload、checkpoint id）。`config_restore` 與 UI「還原」會拒絕覆蓋 checkpoint 之後的人為修改。

`.storage` 管理的項目（UI 自動化、helper、storage dashboard）只能經 `ha_config_set_*`，HA 寫入即生效，因此不支援「只寫入不生效」，卡片會揭露。

## 7. 工具政策

詳見 `ha_chat_agent/server/src/policy/policy.ts`。不採信工具標註；未知工具 X；`ha_call_service` 依 domain 與目標實體分級；area/device/label 目標一律 H；`ha_restart` 需 5 分鐘內通過的設定檢查；工具 schema 變更後需重新確認。

核准綁定 session + 工具 + 參數雜湊；「本對話同範圍允許」只涵蓋同工具同目標、30 分鐘，H 永遠逐次確認；10 分鐘未回應視同拒絕；中斷時取消。

## 8. 背景執行與恢復

事件先寫 SQLite 再廣播（單調 seq）；WS 重連以 `last_seq` 補送，超過保留期送 `reset`；`client_msg_id` 唯一約束防重送；後端重啟時 running turn 標記中斷、不重跑；已送出但沒有回應的 HA 呼叫標記 `in_doubt`，在對話顯示，不自動重做。

## 9. 通知（D5）

App 自己（不是 Agent）經 HA-MCP 呼叫 `persistent_notification.create`：等待核准、錯誤、（選配）完成、額度門檻。通知只附開啟面板的連結，不能直接核准。

## 10. 額度與 MQTT

來源只用 Codex 官方 `account/rateLimits/read` 與 `account/rateLimits/updated`（視窗百分比、長度、重置時間）以及每輪 `thread/tokenUsage`（依 turn id 去重）。MQTT Discovery 實體見 DOCS.md；未知值為 unavailable。

## 11. 上傳與媒體

前端壓縮圖片（長邊 `image_max_edge`、JPEG）；1 MB 分塊上傳、可續傳、重複分塊去重、完成時 sha256 + magic bytes 驗證；影片由 ffmpeg（以 nobody、低優先序、逾時）抽 scene + 均勻影格，最多 `video_max_frames`，以 `localImage` 傳給 Codex 並附時間戳說明。

## 12. 資料目錄

| 路徑 | 內容 | 備份 |
|---|---|---|
| `/data/options.json` | Supervisor 寫入的設定（含 MCP 秘密網址） | 是（HA 本身行為） |
| `/data/app/app.db`、`server_secret` | 事件、session、核准、audit、快捷鍵、用量 | 是 |
| `/data/home/.codex/` | Codex 設定、thread、**auth.json** | auth.json 排除 |
| `/data/checkpoints/` | 設定檔還原點 | 是 |
| `/data/uploads/`、`/data/workspaces/` | 附件、Codex cwd | 排除 |
