# SECURITY — 威脅模型與安全設計（v3，Codex 引擎，2026-11-30）

## 1. 保護目標

| 資產 | 為何重要 |
|---|---|
| `secrets.yaml`、`.storage`、SSH/TLS 金鑰、雲端憑證檔 | 外洩即失去帳號/設備控制 |
| HA 實體控制（鎖、車庫、警報、高功率） | 實體安全 |
| HA 設定完整性 | HA 可用性 |
| HA-MCP 秘密網址 | 持有即等同 HA-MCP 全部能力 |
| ChatGPT 憑證（Codex `auth.json`）/ OpenAI API Key | 帳號、費用 |
| `SUPERVISOR_TOKEN`、MQTT 憑證 | 橫向移動 |
| 對話、附件、HA log | 隱私 |

## 2. 威脅來源

1. **Prompt injection**：實體名稱、log、automation 描述、MCP 回傳、上傳圖片中的文字。假設模型可能做出任何被允許的工具呼叫。
2. 同 LAN 其他裝置直接連容器。
3. CSRF / WebSocket hijacking。
4. 惡意媒體檔。
5. 依賴供應鏈。
6. 本程式 bug（授權 replay、參數替換、崩潰重送）。

## 3. 與參考專案的比較（2026-11-30 查證）

| | ESJavadex/claude-code-ha | magnusoverli/opencode | ambient-home-systems/ha-codex | **HA Chat Agent** |
|---|---|---|---|---|
| Agent 身分 | root | root | root | root |
| HA config | `config:rw` | `homeassistant_config` rw（另掛 `/addon_configs`） | `homeassistant_config` rw | `homeassistant_config` rw |
| Supervisor / HA API | `hassio_api` manager + `homeassistant_api` | 同左 | `homeassistant_api` | **都不開**（走 HA-MCP） |
| Shell | 有 | 有（白名單提示） | 有（`danger-full-access`） | **無（Codex `features.shell_tool=false` 等全關）** |
| 秘密檔 deny list | 無 | 有，只擋讀檔工具，官方文件承認 shell 可繞過 | 無 | 三層：不給工具 + App 路徑政策 + AppArmor（測試機實測 enforce） |
| AppArmor | 無 | 通用 profile，無 HA 路徑規則 | 無 | **自訂子 profile 拒讀敏感路徑** |
| `SUPERVISOR_TOKEN` 對 Agent | 推測可見 | 宣稱隔離 | 推測可見 | 子程序環境白名單排除；AppArmor 拒讀 `/run/s6/container_environment` 與 `/proc/*/environ` |

參考專案沒有一個能保證 root Agent 讀不到 `secrets.yaml`。本設計的關鍵差異是：**Codex 沒有 shell 與檔案工具，設定檔由 App 的政策層讀寫，加上 AppArmor 子 profile（Codex 完全碰不到 `/homeassistant`）**。

## 4. 信任邊界與對策

### 4.1 Ingress 與使用者

- 無 `ports`；拒絕非 `172.30.32.2` 來源（官方：伺服器只會看到 Supervisor 的請求）。
- 必須有 `X-Remote-User-Id`（Supervisor 會移除外部偽造的同名 header）；缺少即拒絕。
- 使用者白名單 `allowed_users`；空白時採首次使用者為擁有者（TOFU），其他人拒絕。
- 狀態變更請求需 `X-HCA-CSRF`（HMAC(user_id)）＋ `Sec-Fetch-Site` 檢查；WS 需一次性 ticket（30 秒）。不回應 CORS。
- CSP `default-src 'self'`；Markdown 禁 raw HTML ＋ DOMPurify；工具結果以純文字呈現。

### 4.2 工具與權限

- Codex 內建的 shell、patch、瀏覽器、computer use、plugin、app、子 agent、hooks 全部關閉（`LOCKDOWN`）；`approvalPolicy: untrusted`、`sandbox: read-only`、`web_search: disabled`。Codex 若仍送出指令或檔案修改核准請求，一律拒絕並列在對話中。
- Codex 只有一個 MCP server：App 內的工具伺服器（127.0.0.1、每個 session 48 位隨機路徑、只接受 loopback）。HA-MCP 秘密網址不進入 Codex 設定。
- 政策在工具伺服器內執行（`ha_chat_agent/server/src/policy/policy.ts`）：X 工具不列出、未知工具拒絕、依參數判級、`write_validate` 的 turn 擋所有生效動作、restart 需要新鮮的通過檢查。
- 確認卡：工具、參數摘要、目標、diff、副作用、還原方式；允許一次／本對話同範圍允許（同工具同目標、30 分鐘、H 不適用）／拒絕。授權綁定 session、工具、參數 sha256、使用者；SQLite 單次狀態轉換防重放；10 分鐘逾時視同拒絕；中斷時取消。
- 不信任 MCP tool annotations；schema 雜湊變更後必須重新確認（MCP 面板可接受新定義）。
- 權限模式：`read_only`（只列出唯讀工具）、`confirm`（預設）、`maintenance`（`maintenance_allow` 白名單內的 C/W 自動，H 仍確認）。

### 4.3 秘密檔（root 也讀不到）

1. **不給工具**：Codex 沒有 shell 與檔案工具。
2. **App 路徑政策**：`config_*` 工具拒絕敏感路徑、symlink 逃逸、`../`；只寫 YAML/Jinja/文字；行內帳密遮蔽後才回給模型。
3. **AppArmor 子 profile `hca_agent`（enforce）**：Codex binary 以 `cx` 轉入，完全不能讀 `/homeassistant/**`、`/data/options.json`、`/data/app/**`、`/proc/*/environ`，也不能執行 `/bin`、`/usr/bin`。與 uid 無關；容器沒有 `CAP_MAC_ADMIN`。啟動時 `hca-probe`（同 profile 的 `cat`）逐項驗證並寫入日誌，測試機實測 `enforced=true`。

主 profile 同樣 deny `secrets.yaml`、`.storage`、`.cloud`，App 自己也讀不到。

### 4.4 ChatGPT 認證

- 官方 Codex 裝置碼登入：只顯示官方網域（`auth.openai.com` 等）的網址與一次性代碼，只推給發起登入的管理員，不寫入 DB、log、通知。
- 本程式碼不讀 `/data/home/.codex/auth.json`；HA 備份排除它。
- `auth_mode` 不自動切換；實際登入類型與設定不符 → 停止聊天。子程序環境移除 `OPENAI_API_KEY`、`CODEX_API_KEY`、`OPENAI_BASE_URL`。
- API Key 與 MCP 網址是 `password` 型 option：只是遮蔽顯示，`/data/options.json` 仍為明文，AppArmor 拒絕 Codex 讀取。

### 4.5 上傳與媒體

伺服器產生 id 與檔名、magic bytes 驗證（不信任 MIME）、sha256、單檔/總量/影片長度上限、`execFile`（無 shell）以 nobody + `nice` + 逾時執行 ffprobe/ffmpeg、影格重新編碼為 JPEG、依保留天數清除。

### 4.6 Log 與 audit

- Audit：時間、session、使用者、工具、等級、決定、結果；不存完整參數與輸出。
- 統一 redactor：MCP 秘密路徑、`Authorization`/Bearer、`sk-…`、JWT、key=value 型秘密、已註冊的秘密值；設定檔行內帳密另外遮蔽。

## 5. 已知限制（誠實揭露）

1. **App 以 root 執行，可寫入整個 HA 設定資料夾（敏感清單除外）。** 寫入只會發生在使用者核准某張 diff 卡之後，且會先備份、檢查、失敗自動還原；但 HA 設定本身沒有 OS 層的寫入隔離。
2. HA-MCP 秘密網址只在 App 的 Node 程序內（`/data/options.json`、記憶體），**不交給 Codex**；Codex 子 profile 讀不到 options.json。
3. HA-MCP 本身權限很大（Supervisor manager）。本 App 只能限制「透過本 App 能呼叫什麼」。HA-MCP 網址在 LAN 上是明文 HTTP。
4. `.storage` 管理的設定只能經 HA-MCP，寫入即生效，沒有先驗證再生效的原子性（卡片會揭露）。
5. 附件、設定檔內容與工具結果會送到 OpenAI 模型。
6. 崩潰時 HA 副作用採 at-most-once，加上 in_doubt 標記；不保證 exactly-once。
7. Codex 新版本若改變 feature 名稱，關閉 shell 的設定可能失效（`configWarning` 會寫入日誌）；此時 AppArmor 仍讓 Codex 讀不到 HA 設定與秘密，也不能執行 `/bin`、`/usr/bin`。升級 Codex 前需重跑 測試機 驗證。
8. 本 App 程式不讀 ChatGPT 憑證；但它存在 `/data/home/.codex/auth.json`（Codex 自行管理），HA 備份排除此檔。
9. 核准卡沒有「從手機通知直接允許」（D5），一律回到 App 內確認。

## 6. 安全驗收（自動化測試 + 測試機實測）

| 項目 | 自動化 | 測試機實測 |
|---|---|---|
| 非 172.30.32.2、缺 user header、非白名單使用者 → 403；跨站 POST、WS 無 ticket → 拒絕 | ✅ | ✅（Ingress） |
| `secrets.yaml`、`.storage/auth`、`../`、symlink 逃逸、`sensitive_paths` → `config_*` 拒絕 | ✅ | — |
| AppArmor：Codex profile 讀 `options.json`、`server_secret`、`secrets.yaml`、`.storage/auth`、`configuration.yaml`、`/proc/1/environ` → 拒絕；`auth.json` → 允許 | — | ✅ 啟動自我檢查 `enforced=true` |
| 封鎖工具、bypass service（shell_command、hassio…）、`ws_command`、`python_transform`、未知工具 → 拒絕且不送到 HA | ✅ | — |
| 核准 replay、跨 session、逾時、H 不能 session 授權、schema 變更需重新確認 | ✅ | 中斷取消 ✅ |
| `write_validate` 不 reload、同 turn 後續 reload/restart/控制被擋；檢查失敗/不明 → 還原 | ✅ | 待使用者核准後實測 |
| Markdown/MCP 結果含 `<script>`、`javascript:` → 不執行（markdown-it html:false + DOMPurify） | ✅ | — |
| 上傳：magic bytes、sha256、offset、重複分塊、大小/總量限制 | ✅ | ✅ |
| log 不含 MCP 秘密路徑、API Key、憑證 | ✅ redact 測試 | ✅ 人工檢視 |
