# ADR 0001：MQTT broker 用 Mosquitto（本機）＋ AWS IoT Core（雲端）

- 狀態：已採用（2026-12-14）
- 取代：規劃初稿中的 EMQX

## 背景

平台需要一個 MQTT broker 接上百到上千台機器人。初稿選 EMQX（功能齊全、內建 shared subscription 與面板），
但 EMQX 是中國公司的產品；目標客戶強調資安、數據在地化，供應鏈來源本身就是評估項目。

## 決定

- **本機開發與展示**：Eclipse Mosquitto 2（Eclipse 基金會、開源、輕量），用 Docker 一鍵啟動。
- **雲端**：AWS IoT Core，每台機器人一張 X.509 憑證，policy 以 `${iot:ClientId}` 限制 topic。
- **雲地混合（加分項）**：場域內放一台 Mosquitto 當地端 broker，以 bridge 把指定 topic 轉到 IoT Core；
  斷網時場域內的控制仍可運作，恢復後再同步。

## 為什麼兩者都能用

協定層只用 MQTT 3.1.1／5 的共同子集：QoS 0/1、retained、Last Will、shared subscription（`$share/`）。
刻意不用 QoS 2（IoT Core 不支援）與 broker 專屬功能。topic 與 ACL 設計在兩邊一對一對應：

| 需求 | Mosquitto | AWS IoT Core |
|---|---|---|
| 機器人只能寫自己的 topic | ACL `pattern write fleet/%c/telemetry` | policy `iot:Publish` on `topic/fleet/${iot:ClientId}/telemetry` |
| 身分 | 帳密（開發） | X.509 憑證 |
| 參數同步 | retained `config/desired`、`config/reported` | 同上，或改用 Device Shadow |

## 取捨

- Mosquitto 是單執行緒、不支援叢集；單台大約可以撐數萬連線，作品規模足夠，但不是正式環境的高可用方案，正式環境交給 IoT Core。
- IoT Core 按連線分鐘與訊息數計費（1000 台每秒一筆遙測，一天約 8,640 萬則），所以壓測在本機 Mosquitto 做，
  雲端只做功能展示，並在 README 估算正式環境成本。
