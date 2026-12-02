# HA Chat Agent

手機優先的 Home Assistant AI 助理。在 App 內執行官方、未修改的 **OpenAI Codex**（`codex app-server`），用你的 ChatGPT 帳號登入，透過你已安裝的 **HA-MCP** 查詢、控制、修改設定與除錯。本專案與 OpenAI、Home Assistant 無關，也未獲其背書。

## 1. 安裝

1. 設定 → 應用程式 → 商店 → 右上角 ⋮ → **存放庫**，加入 `https://github.com/xangin/ha-chat-agent`（或把 `ha_chat_agent/` 資料夾複製到 HA 的 `/addons/`，會出現在「Local apps」）。
2. 安裝 HA Chat Agent。映像已在 GitHub 預先建好（amd64、aarch64），HA 直接下載，不需在本機編譯；**HA 備份也只包含 App 的資料**，不含映像。
3. 在「設定」分頁填好兩項後儲存、啟動：
   - `auth_mode`：`chatgpt`
   - `mcp_url`：HA-MCP 的秘密網址（見 §3）

## 2. 登入 ChatGPT（裝置碼）

1. 開啟側欄的 HA Chat Agent → 右上角 **AI** 標籤 → **開始登入**。
2. 按「在瀏覽器開啟登入頁」，登入 ChatGPT，輸入畫面上的一次性代碼。
3. 完成後面板自動變成已登入，不需要貼回任何東西。

憑證由官方 Codex 存在 App 私有的 `/data/home/.codex/auth.json`；本 App 的程式不讀它，HA 備份也不包含它（還原後需重新登入）。

| `auth_mode` | 說明 |
|---|---|
| `none`（預設） | 聊天停用 |
| `chatgpt` | 用你的 ChatGPT 方案額度 |
| `api_key` | 用 `openai_api_key`，依 API 用量計費 |

兩種模式**不會自動切換**：實際登入的帳號類型與設定不同時，聊天會停止並顯示警告。

## 3. 連接 HA-MCP（只要貼網址）

1. 打開 HA-MCP App 的「日誌」，找到 `Starting MCP server ... on http://0.0.0.0:9583/private_xxxxx`。
2. 把網址中的 `0.0.0.0` 換成 HA-MCP 的內部主機名（App 資訊頁可看到，例如 `81f33d0f-ha-mcp`），貼到本 App 的 `mcp_url`：
   `http://81f33d0f-ha-mcp:9583/private_xxxxx`
3. 重新啟動本 App。右上角 **MCP ✓**＝已連線；點它可看能力、工具與狀態。

這個網址等同 HA-MCP 的完整權限，只存在本 App 內（不會交給 AI、不會出現在日誌）。HA-MCP 不需要開啟任何額外功能；本 App 直接讀寫 YAML 設定檔，不依賴 HA-MCP 的 beta 檔案工具。

## 4. 對話模式（輸入框左側的按鈕）

每個對話可以隨時切換，立即生效：

| 模式 | 行為 |
|---|---|
| ⚡ **自動**（預設） | 查詢、控制、修改設定、reload 直接執行；只有**高風險**（鎖、警報、車庫門、空調、執行 script/automation、刪除、重啟 HA）會跳確認卡 |
| ⏩ **略過** | 全部直接執行，包含高風險，不再詢問 |
| ✋ **核准** | 每個控制或修改都先跳確認卡（允許一次／本對話同範圍允許／拒絕） |
| 📝 **規劃** | 只查詢與調查，提出步驟計畫，不做任何修改；確認後切到「自動」再請它執行 |

- 有確認卡在等時切到「自動」或「略過」，新模式允許的卡會自動通過。
- **所有模式都不變的保護**：設定檢查失敗自動還原、「只檢查不要重新載入」的要求、重啟前必須通過設定檢查、`secrets.yaml` 等敏感檔讀不到、封鎖清單（App 管理、HACS、更新、shell_command、任意 WebSocket 指令…）AI 看不到。
- 新對話的預設模式：App 設定 `default_chat_mode`。App 設定 `permission_mode: read_only` 是全部對話的上限（對話內無法放寬）。

工具等級（決定「自動」模式下哪些要詢問）：

| 等級 | 例子 |
|---|---|
| 唯讀 | 查狀態、搜尋、日誌、trace、模板測試、設定檢查 |
| 控制 | 開關燈、`input_boolean` |
| 設定寫入 | 寫 YAML、`ha_config_set_*`、reload |
| 高風險 | 鎖、警報、車庫門、空調、script/automation 執行、刪除、重啟；`high_risk_entities` 可再加 |
| 封鎖 | AI 看不到 |

對話中不顯示 AI 呼叫了哪些工具，只顯示回覆、確認卡、設定變更摘要，以及「結果不明」的操作。

右上角狀態：**AI ✓**＝ChatGPT 已登入（點它看帳號與額度）；**MCP ✓**＝HA-MCP 已連線（點它看能力、還原點與「資源」：實際使用的記憶體、CPU、資料大小）；斷線時會另外出現「離線／連線中」。

## 5. 修改設定的三種方式

| 你說… | 模式 | 寫入 | HA 設定檢查 | 重新載入 |
|---|---|---|---|---|
| 「先給我看」 | preview | 否 | YAML 語法 | 否 |
| 「改好、檢查，不要重新載入」 | write_validate | 是（依對話模式） | ✅ 真實 HA 檢查 | **不會**（同一輪內之後的 reload／重啟／控制也會被擋） |
| 「改好並套用」 | apply_reload | 是（依對話模式） | ✅ | 檢查通過才 reload 最小範圍 |

- 寫入前自動建立**還原點**（App 的 `/data/checkpoints`，不在 HA 設定資料夾內）。
- 檢查失敗或結果不明 → **自動還原原檔**，不 reload。
- 你在確認前後若用別的方式改了同一個檔案，App 會拒絕覆蓋。
- 還原：請 AI「還原上一次修改」，或點右上角 **MCP** → 還原點 → 查看差異 → 還原。
- UI 管理的項目（`.storage`：UI 建立的自動化、helper、儀表板）只能經 HA-MCP 寫入，**寫入即生效**，卡片會註明。
- `secrets.yaml`、`.storage`、金鑰、資料庫、`.git` 等永遠讀寫不了；設定檔中的 `password:`、`token:` 等行內值會先遮蔽再交給 AI。可用 `sensitive_paths` 再加。
- 重新啟動 HA Core 需要 5 分鐘內通過的設定檢查，並另外確認。

## 6. 對話、模型、快捷鍵

- 關掉頁面、鎖屏，對話會在背景繼續；回來會補上漏掉的內容。重送或雙擊不會重複執行。
- 對話標題：第一個回覆完成後由 AI 自動取一個簡短標題（另開一個不含工具的臨時對話、低推理強度，會用到一點點額度）；你自己改過名稱的對話不會被覆蓋。
- 頂部模型標籤：可選「這個對話」（從下一則訊息生效）或「新對話預設」（之後每個新對話都用它）的模型與推理強度。介面設定的預設會優先於 App 設定的 `model`／`effort`。
- 輸入框上方的快捷鍵：✎ 可新增、編輯、排序、匯入／匯出 JSON；所有裝置共用。可用 `{{input}}`（點擊時詢問）、`{{date}}`、`{{time}}`（HA 時區）。快捷鍵不會略過確認卡。
- 程序中斷時已送出但沒有回應的 HA 操作會標示「結果不明」，不會自動重做。

## 7. 照片與影片

📎 可選相簿、拍照、錄影；也可貼上或拖放圖片。

- 圖片在手機端縮到長邊 `image_max_edge`（預設 2048 px）再上傳。
- 影片以 ffmpeg 依畫面變化＋固定間隔抽出最多 `video_max_frames` 張影格，AI 收到的是**抽樣影格與時間點**，不是完整影片。
- 分塊上傳、可續傳；檔案類型以內容判斷。附件與內容會在送出時傳給 OpenAI 模型。`upload_retention_days` 天後自動刪除。

## 8. 通知

使用 HA 內建的持久通知（左下角鈴鐺）：等待核准（`notify_on_permission`，預設開）、失敗（`notify_on_error`，預設開）、完成（`notify_on_complete`）、額度達 `notify_threshold`%。點通知連結開啟本 App 處理；不能從通知直接允許。

**只在你不在場時通知**：面板開著、畫面可見、且正停在那個對話時，就不會發該對話的核准／完成／失敗通知。判斷方式：頁面在畫面上時，面板透過即時連線告訴 App「目前開著哪個對話」；切到其他 App、鎖螢幕、切到別的分頁或對話、關掉頁面都算不在場。有確認卡還在等時你離開，5 秒後會補發通知；回到該對話時，它的通知會自動收回。額度通知不受影響。

## 9. 額度 sensor（MQTT）

有 Mosquitto 時自動建立（帳密由 Supervisor 提供；`mqtt_enabled: false` 可關閉）：

| 實體 | 內容 |
|---|---|
| `sensor.ha_chat_agent_primary_used` / `_primary_resets` | Codex 主要視窗（目前為 5 小時）使用 % 與重置時間 |
| `sensor.ha_chat_agent_secondary_used` / `_secondary_resets` | 次要視窗（目前為每週） |
| `sensor.ha_chat_agent_rate_limit_reached`、`_plan` | 額度狀態、方案 |
| `sensor.ha_chat_agent_today_input_tokens` / `_cached_tokens` / `_output_tokens` / `_turns` | 今日本 App 實測用量（不是整個帳號） |
| `sensor.ha_chat_agent_task`、`_mcp` | 任務狀態、HA-MCP 連線 |
| `binary_sensor.ha_chat_agent_logged_in` | 是否已登入 |

只顯示 Codex 官方回報的數值；未知時為 unavailable。儀表板範例：`docs/dashboard-native.yaml`、`docs/dashboard-mushroom.yaml`（需 Mushroom 與 button-card）。

## 10. 備份、還原、升級

- HA 備份包含對話、還原點、快捷鍵與設定；**不含** ChatGPT 憑證、附件與工作目錄。還原後請重新登入。
- 升級：Codex 與所有依賴都固定版本，隨 App 版本一起更新；不會在啟動時自動下載。升級前建議先做 HA 備份，升級後看日誌中的 `AppArmor: ... enforced=true` 與 `MCP server hca: ready`。
- 回退：還原升級前的 HA 部分備份（只選本 App）即可回到舊版本與舊資料。

## 11. 安全摘要

- 只能從 HA 側欄（Ingress）開啟，沒有對外 port；`allowed_users` 留空時第一位開啟的管理員成為擁有者。
- Codex 的 shell、檔案修改、瀏覽器、外掛等內建工具全部關閉；它只能呼叫本 App 的受控工具。
- AppArmor 強制模式：Codex 讀不到 HA 設定資料夾、App 設定（含 MCP 網址）與其他程序環境；每次啟動都會自我檢查並寫入日誌。
- 日誌一律遮蔽 API Key、JWT、MCP 秘密路徑與 Bearer token。

## 12. 疑難排解

| 現象 | 處理 |
|---|---|
| 右上角 **MCP ✕** | 確認 HA-MCP App 已啟動、`mcp_url` 主機名與秘密路徑正確；點它 → 重新連線 |
| AI 說「HA 操作暫時不可用」 | 同上；聊天本身仍可使用 |
| 日誌出現 `enforced=false` | AppArmor 未生效：不要讓 AI 修改設定，回報問題 |
| 日誌 `Codex could not find bubblewrap` / `couldn't save diagnostic logs` | Codex 自身的提示，因 shell 已關閉而不影響功能 |
| 確認卡一直沒出現在手機 | 打開 App 頁面即可看到；通知只是提醒 |
