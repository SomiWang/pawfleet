# ADR 0002：後端用 Node.js + TypeScript

- 狀態：已採用（2026-12-14）

## 候選

- Node.js + TypeScript（Fastify、mqtt.js、ws）
- C#（ASP.NET Core、MQTTnet、SignalR）：職缺工具列唯一的後端語言，也是我平常的主力語言

## 決定

用 Node.js + TypeScript，前端（React）、後端、模擬器同一種語言，訊息型別放在 `packages/protocol` 前後端共用。

## 理由與取捨

- 一個人開發全端，同一種語言、同一套工具鏈最快；型別改一次三端都檢查得到。
- 平台的負載主要是 I/O（大量 MQTT 訊息進來、WebSocket 推出去），Node.js 的事件迴圈適合。
- 單執行緒是弱點：若遙測接收成為瓶頸，接收服務可以獨立出來水平擴充（shared subscription），
  或改寫成 C#／Go 服務，因為服務之間只透過 MQTT、資料庫與 JSON Schema 溝通，不綁語言。

## 與語言無關、換語言也不用改的部分

- 訊息格式：JSON Schema（`docs/schemas/`）
- 資料庫：純 SQL migration（`db/migrations/`）
- 基礎設施：`docker-compose.yml`、Mosquitto 設定與 ACL
