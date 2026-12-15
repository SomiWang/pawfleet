# PawFleet：四足機器人車隊管理平台

一個能同時監控、派任務、遠端控制 N 台機器狗的雲端平台。機器人一律用模擬器，重點放在雲端與平台：
高併發連線、指令下發的可靠性、斷線重連、大量高頻遙測的儲存。

> 目前進度：**第 3 步完成**。即時地圖之外，可以從網頁對單台或全隊下指令（暫停、返航、急停…），
> 看到每個指令從送出、送達到結果的時間軸，也能遠端改參數並確認機器狗已套用。在 40% 掉封包下仍然每個指令都有正確結果、沒有重複執行。

![車隊即時地圖與遠端指令](docs/images/commands.png)

<sub>選取一台機器狗：藍線是最近的軌跡，右側可以下指令，每個指令顯示送出、機器狗收到、結果的時間；速度設 2.5 m/s 超過這個型號的上限，被機器狗拒絕。更多截圖：[軌跡與事件](docs/images/robot-detail.png)、[手機版地圖](docs/images/mobile.png)、[手機版指令](docs/images/commands-mobile.png)。</sub>

## 架構

```
 ┌──────────────┐  MQTT (QoS0 遙測 / QoS1 事件、指令、ack)   ┌──────────────┐
 │ 機器狗 × N    │ ◄──────────────────────────────────────► │  MQTT broker │
 │ （模擬器）    │   Last Will、retained 狀態與參數           │ 本機 Mosquitto│
 └──────────────┘                                            │ 雲端 IoT Core │
                                                             └──────┬───────┘
                                                                    │ $share/ 分攤訂閱
                                    ┌───────────────────────────────┴──┐
                                    │ 後端 ingest：驗證、批次寫入、最新狀態 │
                                    │ 後端 api：REST、WebSocket 推播        │
                                    └──────┬──────────────────┬───────┘
                                           │                  │
                               ┌───────────▼────────┐  ┌──────▼─────┐
                               │ PostgreSQL +        │  │ Redis      │
                               │ TimescaleDB         │  │ 最新狀態    │
                               └────────────────────┘  │ + pub/sub  │
                                                       └─────┬──────┘
                                              每 500 ms 合併推播 │ WebSocket
                                                       ┌─────▼──────┐
                                                       │ React 地圖  │
                                                       └────────────┘
```

### 後端的兩個角色

後端是同一份程式，用 `ROLE` 環境變數決定跑哪些部分（預設 `all`，開發時一個程序全包）：

- **ingest**：用 shared subscription（`$share/ingest/fleet/+/telemetry`）收訊息，每則用 JSON Schema 驗證，
  遙測每 500 ms 或滿 1000 筆用一次 `INSERT … SELECT FROM unnest(...)` 批次寫入；最新狀態每 250 ms 批次寫進 Redis 並廣播。
  開多個 ingest 實例時 broker 自動分攤訊息。
- **api**：REST API 與 WebSocket。每個實例從 Redis 訂閱狀態變動，自己維護一份快照，
  每 500 ms 只把「這段時間有變動的機器狗」送給各瀏覽器（同一台變動多次只送最新一次）。
  瀏覽器端用 CSS transition 補間，看起來是連續移動。

兩個角色只透過 Redis 與資料庫溝通，可以各自水平擴充。

## 目錄

| 路徑 | 內容 |
|---|---|
| [`docs/protocol.md`](docs/protocol.md) | MQTT topic、QoS、指令狀態機、desired/reported 參數同步 |
| [`docs/schemas/`](docs/schemas/) | 每種訊息的 JSON Schema（權威規格） |
| [`docs/decisions/`](docs/decisions/) | 架構決策紀錄（ADR）：為什麼用 Mosquitto + IoT Core、為什麼後端用 Node.js |
| [`db/migrations/`](db/migrations/) | 資料庫 schema（hypertable、壓縮、保留期、每分鐘連續聚合、指令與稽核） |
| [`infra/mosquitto/`](infra/mosquitto/) | broker 設定、以 clientId 綁定 topic 的 ACL |
| [`packages/protocol/`](packages/protocol/) | 前後端與模擬器共用的 TypeScript 型別、topic 工具 |
| [`simulator/`](simulator/) | 機器狗模擬器與開發工具 `fleetctl` |
| [`backend/`](backend/) | 後端：MQTT 接收（ingest）、REST API、WebSocket 推播 |
| [`web/`](web/) | React 前端：廠區即時地圖、機器狗清單與詳細資訊、事件（響應式，手機可用） |

## 快速開始

需要 Docker 與 Node.js 22 以上。

```bash
cp .env.example .env
docker compose up -d          # Mosquitto、TimescaleDB、Redis（資料表由後端啟動時建立）
npm install
npm test                      # 模擬器與後端的測試（後端整合測試會在 db 裡另建 pawfleet_test）

npm run dev:backend           # 後端 http://localhost:3000（終端機 1）
npm run sim                   # 啟動 10 台機器狗（終端機 2）
npm run dev:web               # 前端 http://localhost:5173（終端機 3）
```

打開 http://localhost:5173 就能看到機器狗在平面圖上巡檢。也可以直接看 MQTT 訊息：`npm run fleetctl -- watch dog-003`。

### REST API

| 路徑 | 內容 |
|---|---|
| `GET /api/site` | 廠區平面圖、巡檢路線、充電座 |
| `GET /api/robots` | 全部機器狗與即時狀態 |
| `GET /api/robots/:id` | 單台詳細資訊與參數（desired／reported） |
| `GET /api/robots/:id/track?minutes=5` | 最近的移動軌跡（從 TimescaleDB 讀） |
| `GET /api/events?robotId=&limit=` | 近期事件 |
| `POST /api/robots/:id/commands` | 下指令 `{"type":"pause"}`、`{"type":"set_speed","params":{"speed":1.2}}`，回 202 與指令狀態 |
| `GET /api/robots/:id/commands` | 這台最近的指令與結果 |
| `GET /api/commands/:id` | 單一指令狀態 |
| `GET /api/commands/stats?minutes=10` | 各狀態數量、平均送出次數、結果延遲 p50/p99 |
| `POST /api/fleet/estop` | 全隊急停（不帶參數＝所有在線的；可帶 `robotIds`） |
| `GET`／`PUT /api/robots/:id/config` | 參數 desired／reported 與同步狀態；PUT 只需送要改的欄位 |
| `GET /api/metrics` | 每秒訊息數、端到端延遲 p50/p95/p99、批次寫入狀態、指令派送統計、WebSocket 推播統計 |
| `WS /ws` | 連上先收快照，之後收增量更新、事件、指令狀態、參數變動；可送 `{"type":"subscribe","robots":["dog-001"]}` 只收部分 |

### 指令可靠性測試

```bash
npm run reliability -w backend -- --commands 200 --drop 0.2 --latency 200
```

經由正式 REST API 對所有在線機器狗下 200 個指令，同時透過模擬器控制 API 開啟掉封包與延遲，
最後比對「機器狗實際執行的次數」與「雲端記錄為完成的數量」。開發機實測（10 台，每個指令有效期 20 秒）：

| 掉封包／延遲 | 結果 | 送出次數 | 下指令 → 收到結果 | 機器狗擋下的重複 | 執行次數 = 完成數 |
|---|---|---|---|---|---|
| 0%／0 ms | 200 完成 | 全部 1 次 | p50 48 ms、p99 63 ms | 0 | 200 = 200 |
| 20%／≤200 ms | 200 完成 | 67% 1 次，最多 6 次 | p50 275 ms、p99 8.5 秒 | 55 | 200 = 200 |
| 40%／≤200 ms | 200 完成 | 最多 13 次 | p50 2.3 秒、p99 18.8 秒 | 141 | 200 = 200 |

第一版在 40% 時有 3 個指令被判定逾時，但機器狗其實已經執行（結果 ack 一直被丟掉）。
修正方式是過期後再重送 10 秒「問結果」：機器狗先去重再判斷到期，所以會重發當時的結果（見 `docs/protocol.md`）。

模擬器也可以跑在容器裡：`docker compose --profile sim up -d`。

### 直接用 MQTT 下指令（除錯工具 `fleetctl`）

```bash
npm run fleetctl -- cmd dog-003 pause
npm run fleetctl -- cmd dog-003 resume
npm run fleetctl -- cmd dog-003 set_speed '{"speed":0.6}'
npm run fleetctl -- cmd dog-003 estop
npm run fleetctl -- config dog-003 '{"patrolSpeed":0.8,"returnBatteryThreshold":30}'
```

平常從網頁或 REST API 下指令即可；`fleetctl` 繞過後端、直接以後端身分發 MQTT，用來單獨測試機器狗端。它的重送邏輯與後端派送器相同：送出 → 等 ack → 逾時用同一個 commandId 重送 → 到期仍無結果判定 timed_out。

### 故障注入（展示「故意弄壞它」）

模擬器在 `localhost:8090` 開一個控制 API：

```bash
curl -XPOST localhost:8090/faults -d '{"dropRate":0.2,"latencyMs":300}'   # 20% 掉封包 + 最多 300 ms 延遲
curl -XPOST localhost:8090/faults -d '{"disconnectRatePerMin":0.05}'      # 每台每分鐘 5% 機率突然斷線
curl -XPOST localhost:8090/disconnect -d '{"count":3}'                    # 立刻讓 3 台斷線（觸發 Last Will）
curl localhost:8090/stats
docker compose restart mosquitto                                          # 重啟 broker，看全隊重連
```

壓測用的大批機器狗（例如 `ROBOT_COUNT=1000 ROBOT_ID_PREFIX=load CONTROL_PORT=8091 npm run sim`）會被後端自動登記，
測完用 `scripts/remove-sim-robots.sh load 1000` 清掉 broker、Redis、資料庫裡的資料。

## 模擬器設定（環境變數）

| 變數 | 預設 | 說明 |
|---|---|---|
| `ROBOT_COUNT` | 10 | 機器狗台數 |
| `ROBOT_ID_PREFIX` / `ROBOT_ID_OFFSET` | `dog` / 1 | ID 格式 `dog-001` |
| `AUTO_PATROL` | true | 啟動後自動沿預設路線循環巡檢 |
| `BATTERY_DRAIN` | 1 | 耗電倍率；展示自動返航時可調到 20 |
| `FALL_RATE_PER_HOUR` | 0.5 | 每台每小時跌倒機率（跌倒 8 秒後自動恢復） |
| `DROP_RATE` / `LATENCY_MS` / `DISCONNECT_RATE` | 0 | 故障注入初始值（之後可用控制 API 改） |
| `KEEPALIVE_SEC` | 10 | MQTT keepalive；決定無聲斷線多久後被判定離線 |
| `STARTUP_SPREAD_MS` | 台數 × 20，上限 10 秒 | 把啟動連線攤開，避免同時湧入 |

## 已驗證的行為

在開發機（Docker 本機 Mosquitto）上實測：

| 情境 | 結果 |
|---|---|
| 正常下指令 | `received` → `completed`，約 50 ms |
| 狀態不允許（巡檢中下 `resume`） | `rejected / invalid_state` |
| 參數超出硬體範圍（`telemetryIntervalMs: 50`） | 其他欄位套用，該欄位列在 `reported.rejected` |
| 30% 掉封包 + 300 ms 延遲，連下 4 次指令 | 全部最終 `completed`，最多重送到第 3 次；重送不會重複執行 |
| 用 dog-001 的身分發布 dog-002 的 topic | ACL 擋下，訂閱端收不到 |
| 讓 2 台突然斷線 | broker 立刻送出 Last Will（`reason: lwt`），1 秒內退避重連回線上 |
| 重啟 broker | 10 台在 2 秒內全部重連 |
| 1000 台、每台每秒 1 筆遙測 | 全部連線，約 1,000 則/秒；模擬器約 130 MB 記憶體，Mosquitto 約 15 MB |

第 2 步（後端與前端）實測：

| 情境 | 結果 |
|---|---|
| 20 台，含跌倒與低電量 | 地圖即時移動；事件去重後寫入資料庫並立即推到瀏覽器 |
| 20 台時的端到端延遲（機器人送出 → 後端收到） | p50 1 ms、p99 44 ms |
| 1000 台經過完整後端 | 約 1,020 則/秒全部寫入，延遲 p50 4 ms、p99 11 ms；每批約 480 筆、一次 INSERT 7 ms；後端約 150 MB 記憶體 |
| 1000 台時一個瀏覽器的推播量 | 每秒 2 次、每次約 500 台、約 218 KB/s（之後可做差量編碼或只推可視範圍） |
| 讓 3 台突然斷線 | 資料庫記錄 `lwt` 離線與重新上線；重啟後端時 retained 快照不會被誤記成上下線歷史 |

以上是開發機單次測量（Docker 本機），正式壓測（逐步加量找上限、瓶頸分析）在第 6 步。

## 設計重點（摘要，細節見 `docs/protocol.md`）

- **QoS**：遙測 QoS 0（下一秒就補上）；事件、指令、ack QoS 1 加應用層 ID 去重；不用 QoS 2（IoT Core 不支援）。
- **指令可靠性**：commandId 重送不變、機器人端 LRU 去重、`expiresAt` 晚到即丟、急停不受到期與狀態限制。
- **持久 session**：機器人用 `clean: false`，離線期間的指令由 broker 保留，重連後送達再由 `expiresAt` 判斷要不要執行。
- **斷線**：Last Will（retained）標示離線；重連用指數退避加 full jitter，上限 30 秒。
- **參數同步**：desired/reported 皆 retained、帶單調遞增 version，概念與 AWS IoT Device Shadow 相同。
- **資料**：遙測進 TimescaleDB hypertable，7 天後壓縮、90 天後刪除；圖表讀每分鐘連續聚合，並以 seq 跨度估算收包率。
- **資安**：MQTT 不允許匿名，ACL 以 clientId 綁定 topic；後端再檢查 payload 的 robotId 與 topic 一致；稽核紀錄 append-only。
- **不信任輸入**：所有進來的 MQTT 訊息用 `docs/schemas` 驗證，不合格的記數丟棄；亂序到達的舊遙測照樣寫進歷史，但不會蓋掉最新位置。
- **背壓**：資料庫變慢時遙測暫存在記憶體（上限 5 萬筆，超過丟最舊的並記數）；瀏覽器網路慢時跳過該輪推播，下一輪送最新狀態。
- **retained 與 shared subscription**：MQTT 5 規定 shared subscription 不送 retained 訊息，所以後端啟動時另用一般訂閱
  （帶 subscription identifier）讀一次上線狀態快照，讀完退訂。
- **指令派送以資料庫為準**：API 只寫入 `commands` 並叫醒派送器；派送器用 `FOR UPDATE SKIP LOCKED` 掃描、重送、判定逾時，
  可多實例、可重啟接手。機器狗端以 commandId 去重，所以重送永遠安全（at-least-once 傳送 + 冪等執行 ≈ exactly-once 效果）。
- **急停**：最高優先、重送間隔 500 ms、機器狗端不看到期時間；網頁有「全隊急停」（按兩次確認，不用瀏覽器對話框）。
- **Last Will 的漏網之魚**：broker 當掉時不會送 Last Will，後端 60 秒沒收到消息就自行判定離線。
- **資料庫 migration**：後端啟動時依序執行 `db/migrations`，用 advisory lock 避免多實例同時執行；
  TimescaleDB 連續聚合不能在 transaction 內建立，這類檔案標記 `migrate:no-transaction` 後逐句執行。
- **地圖用 SVG 而不是 Leaflet**：巡檢場域是室內平面圖、座標單位是公尺，SVG 直接用同一個座標系，不需要經緯度投影。

## 開發步驟

1. ✅ 地基：Docker Compose、通訊協定與 schema、資料庫、模擬器
2. ✅ 最細完整路徑：後端接收遙測 → TimescaleDB 與 Redis → WebSocket → React 地圖
3. ✅ 指令與參數：後端指令服務狀態機、重送排程、參數對帳介面、全隊急停、可靠性測試
4. 3D 姿態檢視（約 2～3 天）：點一台機器狗開 3D 視窗（React Three Fiber），顯示簡化的四足模型；
   模擬器在遙測加送機身傾角（roll／pitch）與四條腿的關節角度，跌倒時看得出機身翻倒
5. 任務、歷史圖表、JWT 登入與三種角色、稽核紀錄
6. 壓測與數據：1000 台、故障注入、p50/p99
7. 上 AWS：Terraform、IoT Core、TLS、GitHub Actions
8. 包裝：架構圖、展示影片
