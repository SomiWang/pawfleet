# PawFleet：四足機器人車隊管理平台

一個能同時監控、派任務、遠端控制 N 台機器狗的雲端平台。機器人一律用模擬器，重點放在雲端與平台：
高併發連線、指令下發的可靠性、斷線重連、大量高頻遙測的儲存。

> 目前進度：**第 1 步「地基」完成**（基礎設施、通訊協定、資料庫 schema、機器狗模擬器）。
> 後端（Node.js + TypeScript）與 React 前端是下一步。

## 架構

```
 ┌──────────────┐  MQTT (QoS0 遙測 / QoS1 事件、指令、ack)   ┌──────────────┐
 │ 機器狗 × N    │ ◄──────────────────────────────────────► │  MQTT broker │
 │ （模擬器）    │   Last Will、retained 狀態與參數           │ 本機 Mosquitto│
 └──────────────┘                                            │ 雲端 IoT Core │
                                                             └──────┬───────┘
                                                                    │ $share/ 分攤訂閱
                                    ┌───────────────────────────────┴──┐
                                    │ 後端（下一步）：遙測接收、指令服務、 │
                                    │ REST API、WebSocket 推播            │
                                    └──────┬──────────────────┬───────┘
                                           │                  │
                               ┌───────────▼────────┐  ┌──────▼─────┐
                               │ PostgreSQL +        │  │ Redis      │
                               │ TimescaleDB         │  │ 最新狀態    │
                               └────────────────────┘  └────────────┘
```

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

## 快速開始

需要 Docker 與 Node.js 22 以上。

```bash
cp .env.example .env
docker compose up -d          # Mosquitto、TimescaleDB、Redis
npm install
npm test                      # 模擬器單元測試（含 JSON Schema 驗證）

npm run sim                   # 啟動 10 台機器狗（另開一個終端機）
npm run fleetctl -- watch dog-003
```

模擬器也可以跑在容器裡：`docker compose --profile sim up -d`。

### 下指令與改參數（後端完成前用 `fleetctl`）

```bash
npm run fleetctl -- cmd dog-003 pause
npm run fleetctl -- cmd dog-003 resume
npm run fleetctl -- cmd dog-003 set_speed '{"speed":0.6}'
npm run fleetctl -- cmd dog-003 estop
npm run fleetctl -- config dog-003 '{"patrolSpeed":0.8,"returnBatteryThreshold":30}'
```

`fleetctl cmd` 使用與之後後端指令服務相同的邏輯：送出 → 等 ack → 逾時用同一個 commandId 重送 → 到期仍無結果判定 timed_out。

### 故障注入（展示「故意弄壞它」）

模擬器在 `localhost:8090` 開一個控制 API：

```bash
curl -XPOST localhost:8090/faults -d '{"dropRate":0.2,"latencyMs":300}'   # 20% 掉封包 + 最多 300 ms 延遲
curl -XPOST localhost:8090/faults -d '{"disconnectRatePerMin":0.05}'      # 每台每分鐘 5% 機率突然斷線
curl -XPOST localhost:8090/disconnect -d '{"count":3}'                    # 立刻讓 3 台斷線（觸發 Last Will）
curl localhost:8090/stats
docker compose restart mosquitto                                          # 重啟 broker，看全隊重連
```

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

正式壓測（p50/p99 延遲、吞吐量上限、瓶頸分析）在後端完成後做（開發步驟第 5 步）。

## 設計重點（摘要，細節見 `docs/protocol.md`）

- **QoS**：遙測 QoS 0（下一秒就補上）；事件、指令、ack QoS 1 加應用層 ID 去重；不用 QoS 2（IoT Core 不支援）。
- **指令可靠性**：commandId 重送不變、機器人端 LRU 去重、`expiresAt` 晚到即丟、急停不受到期與狀態限制。
- **持久 session**：機器人用 `clean: false`，離線期間的指令由 broker 保留，重連後送達再由 `expiresAt` 判斷要不要執行。
- **斷線**：Last Will（retained）標示離線；重連用指數退避加 full jitter，上限 30 秒。
- **參數同步**：desired/reported 皆 retained、帶單調遞增 version，概念與 AWS IoT Device Shadow 相同。
- **資料**：遙測進 TimescaleDB hypertable，7 天後壓縮、90 天後刪除；圖表讀每分鐘連續聚合，並以 seq 跨度估算收包率。
- **資安**：MQTT 不允許匿名，ACL 以 clientId 綁定 topic；稽核紀錄 append-only。

## 開發步驟

1. ✅ 地基：Docker Compose、通訊協定與 schema、資料庫、模擬器
2. 最細完整路徑：後端接收遙測 → TimescaleDB 與 Redis → WebSocket → React 地圖
3. 指令與參數：後端指令服務狀態機、重送排程、參數對帳介面
4. 任務、歷史圖表、JWT 登入與三種角色、稽核紀錄
5. 壓測與數據：1000 台、故障注入、p50/p99
6. 上 AWS：Terraform、IoT Core、TLS、GitHub Actions
7. 包裝：架構圖、展示影片
