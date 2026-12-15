# PawFleet 機器人通訊協定（v1）

機器人與雲端之間全部走 MQTT（本機 Mosquitto，雲端 AWS IoT Core）。訊息內容是 JSON，
每種訊息都有 JSON Schema（[`docs/schemas/`](schemas/)），後端不論用哪種語言都以這份規格為準，
模擬器的測試也用同一份 schema 驗證自己送出的訊息。

## 識別與權限

- `robotId` 同時是 MQTT `clientId`，格式 `^[a-z0-9][a-z0-9-]{1,62}$`，例如 `dog-001`。
- Broker 的 ACL 以 clientId 綁定 topic：機器人只能發布 `fleet/{自己的 clientId}/...`，只能訂閱自己的 `cmd` 與 `config/desired`
  （Mosquitto 用 `%c`，AWS IoT Core policy 用 `${iot:ClientId}`，見 [`infra/mosquitto/acl`](../infra/mosquitto/acl)）。
- 同一個 clientId 重複連線時 broker 會踢掉舊連線，這也代表「同一台機器人只有一條連線」。

## Topic 一覽

| Topic | 方向 | QoS | Retained | 頻率 | Schema |
|---|---|---|---|---|---|
| `fleet/{robotId}/telemetry` | 機器人 → 雲 | 0 | 否 | 預設每秒 1 次 | [telemetry](schemas/telemetry.schema.json) |
| `fleet/{robotId}/status` | 機器人 → 雲 | 1 | 是 | 上線、下線時 | [status](schemas/status.schema.json) |
| `fleet/{robotId}/event` | 機器人 → 雲 | 1 | 否 | 事件發生時 | [event](schemas/event.schema.json) |
| `fleet/{robotId}/cmd` | 雲 → 機器人 | 1 | 否 | 使用者下指令時 | [command](schemas/command.schema.json) |
| `fleet/{robotId}/cmd/ack` | 機器人 → 雲 | 1 | 否 | 每個指令 1～2 次 | [command-ack](schemas/command-ack.schema.json) |
| `fleet/{robotId}/config/desired` | 雲 → 機器人 | 1 | 是 | 參數變更時 | [config-desired](schemas/config-desired.schema.json) |
| `fleet/{robotId}/config/reported` | 機器人 → 雲 | 1 | 是 | 套用參數後、每次上線 | [config-reported](schemas/config-reported.schema.json) |

後端訂閱建議用 shared subscription 分攤負載，例如 `$share/ingest/fleet/+/telemetry`，多個接收 worker 水平擴充。

### QoS 的取捨

- **遙測用 QoS 0**：每秒一筆，掉一筆下一秒就補上；用 QoS 1 會讓 broker 和機器人多一倍封包與狀態，1000 台時代價明顯。
- **事件、指令、ack 用 QoS 1**：不能掉，但可能重複，所以每筆都帶 ID（`eventId`、`commandId`），由接收端去重。
- **不用 QoS 2**：IoT Core 不支援，而且應用層去重比 QoS 2 的四次握手便宜。

## 上線、離線與重連

1. 連線時設定 Last Will：`fleet/{id}/status`，`{"online":false,"reason":"lwt"}`，QoS 1，retained。
2. 連上後發布 `status` `{"online":true,"reason":"connected"}`（retained）與目前的 `config/reported`（retained），再訂閱 `cmd` 與 `config/desired`。
3. keepalive 預設 10 秒；機器人無聲斷線時，broker 約 1.5 × keepalive（約 15 秒）後送出 Last Will，地圖上變成離線。
4. 正常關機先發布 `{"online":false,"reason":"graceful"}` 再斷線，可區分「關機」和「失聯」。
   broker 本身當掉時沒有人送 Last Will，所以後端另外判定：60 秒沒有任何訊息就記為離線（`reason = timeout`）。
5. 斷線後用指數退避加隨機抖動（full jitter）重連：`delay = random(0, min(30s, 1s × 2^n))`，避免整個車隊同時重連打垮 broker。
6. 因為 `config/desired` 是 retained，重連後一訂閱就會拿到最新參數，雲端不用另外補送。

## 指令（cmd）

### 訊息欄位

- `commandId`：UUID。**重送時不變**，機器人用它去重。
- `issuedAt`／`expiresAt`：機器人收到時若 `now > expiresAt` 就回 `rejected`／`expired`，不執行。
  例如「開始任務」晚了 30 秒才送到，現場狀況可能已經改變，寧可讓使用者重下。
- `priority`：`estop` 一律是 `emergency`。**急停不看到期時間**（晚到的急停還是應該停），也不受 `paused` 等狀態限制。
- `attempt`：第幾次送出，僅供觀察。

### 機器人端處理順序

```
收到 cmd
 ├─ commandId 在最近處理過的清單（LRU 1000 筆）裡？ → 重發上次的結果 ack（duplicate=true），不再執行
 ├─ 非 estop 且已過期？                          → ack rejected / expired
 ├─ 先回 ack received
 ├─ 狀態不允許（例如急停中要 resume）？          → ack rejected / invalid_state 或 estopped
 └─ 執行 → ack completed 或 failed
```

### 雲端狀態機（後端實作）

```
          publish             ack received          ack completed
 queued ─────────► sent ─────────────────► received ─────────────► completed
                    │  ▲                       │
       timeout 未到期│  │重送（attempt+1）      ├──► failed
                    └──┘                       └──► rejected
                    │
                    └── 超過 expiresAt + 10 秒仍沒有結果 ──► timed_out
```

- 預設重送間隔：一般指令 2 秒、急停 500 毫秒。已經收到 `received`、但結果 ack 遲遲沒來時，也每 2 秒重送一次，
  機器人去重後會重發上次的結果。
- **過期後再問 10 秒結果**：機器人「先去重、再判斷到期」，所以過期後重送的指令，執行過的會拿到當時的結果，
  沒收到過的會拿到 `rejected / expired`（確定沒執行）。`timed_out` 因此只代表「這段時間完全聯絡不到機器狗，結果未知」。
  逾時之後才到的真實結果仍會被採用。
- 派送器用 `FOR UPDATE SKIP LOCKED` 掃描資料表，多個後端實例同時跑也不會重複發送同一輪；後端重啟後由下一個實例接手。
- 指令狀態全部寫進 `commands` 資料表（見 [`db/migrations`](../db/migrations)），介面可以看到每個指令最後的結果。

### 指令類型

| type | params | 允許的機器人狀態 |
|---|---|---|
| `pause` | — | patrolling、returning |
| `resume` | — | paused |
| `return_to_dock` | — | 除了 estopped、fault 以外 |
| `estop` | — | 任何狀態 |
| `release_estop` | — | estopped（回到 idle） |
| `set_speed` | `{ "speed": 0.1～3.0 }` | 除了 estopped、fault 以外 |
| `start_mission` | `{ "missionId", "waypoints": [{x,y}...], "loop"?: bool }` | idle、paused、charging（電量需高於返航門檻） |
| `cancel_mission` | — | patrolling、paused（回到 idle） |

## 參數（desired / reported）

和 AWS IoT Device Shadow 同一個概念：

1. 雲端發布 `config/desired`（retained），`version` 單調遞增。
2. 機器人忽略 `version` 小於等於已套用版本的 desired；否則檢查每個欄位是否在硬體允許範圍，套用合法欄位，
   發布 `config/reported`（retained），同一個 `version`，被拒絕的欄位列在 `rejected`。
3. 後端比對 `desired.version == reported.version` 判斷是否同步；介面顯示「同步中」直到兩者一致。
4. 雲端新版本號 = max(desired, reported) + 1，避免機器人已套用較新版本（例如之前由其他工具設定）時把新設定當成舊版忽略。
5. desired 已發布但機器人在線卻 5 秒內沒回報同版本，派送器會再發布一次；機器人離線時不反覆發布（retained，上線就會拿到）。

## 座標系

廠區平面圖，單位公尺，原點在左上角，x 向右、y 向下；`heading` 以度為單位，0 = 朝 +x，順時針增加。
模擬器的預設廠區是 120 m × 80 m（[`packages/protocol/src/site.ts`](../packages/protocol/src/site.ts)，前端與模擬器共用）。
