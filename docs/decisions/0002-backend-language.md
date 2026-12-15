# ADR 0002: Backend in Node.js + TypeScript

- Status: accepted (2026-12-14)

## Options

- Node.js + TypeScript (Fastify, mqtt.js, ws)
- C# (ASP.NET Core, MQTTnet, SignalR): the only backend language in the job's tool list, and my usual main language

## Decision

Use Node.js + TypeScript, so the frontend (React), backend and simulator share one language, and message types live in `packages/protocol`, shared by all of them.

## Reasons and trade-offs

- For one person building the full stack, one language and one toolchain is fastest; change a type once and all three parts are checked.
- The platform's load is mostly I/O (many MQTT messages in, WebSocket pushes out), which suits the Node.js event loop.
- Single-threading is the weak spot: if telemetry ingest becomes the bottleneck, the ingest service can be split out and scaled horizontally (shared subscriptions),
  or rewritten as a C# / Go service, since services only talk through MQTT, the database and JSON Schemas and are not tied to a language.

## Language-independent parts that would not change with another language

- Message format: JSON Schemas (`docs/schemas/`)
- Database: plain SQL migrations (`db/migrations/`)
- Infrastructure: `docker-compose.yml`, Mosquitto config and ACL
