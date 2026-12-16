# PawFleet: fleet management for quadruped robots

A cloud platform for monitoring, tasking and remotely controlling N robot dogs at once. The robots are all simulated; the focus is the cloud and the platform:
many concurrent connections, reliable command delivery, reconnects after disconnects, and storing large volumes of high-rate telemetry.

> Status: **step 3 done, plus mission planning, floors and path planning**. On top of the live map, the web UI can send commands to one robot or the whole fleet (pause, return to dock, recall, e-stop…),
> shows a timeline of each command from sent to delivered to result, and can change config remotely and confirm the robot applied it. At 40% packet loss every command still gets the correct result and nothing runs twice.
> Patrol routes are drawn on the map, saved, assigned to several robots at once and followed waypoint by waypoint; the charging area shows which docks are in use and each robot's battery while it charges.
> The site has two floors with walls, doors, racks and elevators; robots plan their own way with A* and ride the elevator between floors, and a chaos level adds obstacles, sensor faults, falls and disconnects to make the fleet less predictable.

> Live demo on AWS (Tokyo): https://54-64-253-16.sslip.io (password-protected; ask for access). Deployed with Terraform, see [docs/deploy-aws.md](docs/deploy-aws.md).

![Live fleet map and remote commands](docs/images/commands.png)

<sub>One robot selected: the blue line is its recent track, and the right panel sends commands, each showing when it was sent, received by the robot, and finished. A speed of 2.5 m/s is above this model's limit, so the robot rejected it. More screenshots: [track and events](docs/images/robot-detail.png), [mobile map](docs/images/mobile.png), [mobile commands](docs/images/commands-mobile.png).</sub>

![Mission planning: a saved route assigned to three robots, with progress and charging docks](docs/images/missions.png)

<sub>Missions tab: the purple route was drawn by clicking the map ([planning view](docs/images/mission-planning.png)), then started on three robots with one click; each robot's row shows which waypoint it is heading to. In the charging area, a dock lights up while its robot charges (battery under it) and turns blue while its robot is on the way back; the selected robot's dock gets a dashed outline ([example](docs/images/robot-on-mission.png)). The demo bar under the map speeds up the battery clock and injects packet loss or latency.</sub>

![Path planning: waypoints joined by A* paths through doors and around racks](docs/images/path-planning.png)

<sub>Planning a route on 1F: the numbered points are the clicks, the lines between them are the paths the robots will actually walk (through the doors, between the racks). Clicking on a wall or rack is refused. The floor switch under the map shows how many robots are on each floor ([2F view](docs/images/floor-2f.png)); with Chaos on High the Events tab fills with obstacles, sensor faults and falls ([example](docs/images/floors-chaos.png)).</sub>

## Architecture

The web app has an **Architecture** page (top bar, or `/#architecture`) with this diagram drawn live: which broker is in use, messages per second, robot-to-cloud latency and command round trip, read from `/api/metrics` every 2 s.

![Architecture page](docs/images/architecture.png)

A second page, **AI Gateway** (`/#ai-gateway`), is a de-identified case study of another AWS system: a governed gateway that puts developers' AI coding assistants behind per-person keys, budgets, PII and secret guardrails and an audit trail, reaching Amazon Bedrock in-region over an SSM tunnel with no open ports ([screenshot](docs/images/ai-gateway.png)).

```
 ┌──────────────┐  MQTT (QoS0 telemetry / QoS1 events,      ┌──────────────┐
 │ Robot dogs×N │       commands, acks)                      │  MQTT broker │
 │ (simulator)  │ ◄──────────────────────────────────────► │ local:       │
 └──────────────┘   Last Will, retained status and config    │  Mosquitto   │
                                                             │ cloud:       │
                                                             │  IoT Core    │
                                                             └──────┬───────┘
                                                                    │ $share/ shared subscription
                                    ┌───────────────────────────────┴──┐
                                    │ backend ingest: validate,         │
                                    │   batch writes, latest state      │
                                    │ backend api: REST, WebSocket push │
                                    └──────┬──────────────────┬───────┘
                                           │                  │
                               ┌───────────▼────────┐  ┌──────▼─────┐
                               │ PostgreSQL +        │  │ Redis      │
                               │ TimescaleDB         │  │ live state │
                               └────────────────────┘  │ + pub/sub  │
                                                       └─────┬──────┘
                                     merged push every 500 ms │ WebSocket
                                                       ┌─────▼──────┐
                                                       │ React map  │
                                                       └────────────┘
```

### The backend's two roles

The backend is one codebase; the `ROLE` environment variable decides which parts run (default `all`, one process for development):

- **ingest**: receives messages through a shared subscription (`$share/ingest/fleet/+/telemetry`) and validates each one against its JSON Schema.
  Telemetry is batch-written every 500 ms or every 1000 rows with a single `INSERT … SELECT FROM unnest(...)`; the latest state is batch-written to Redis and broadcast every 250 ms.
  With several ingest instances, the broker spreads messages across them.
- **api**: REST API and WebSocket. Each instance subscribes to state changes in Redis and keeps its own snapshot;
  every 500 ms it sends each browser only the robots that changed in that window (a robot that changed several times is sent once, with its latest state).
  The browser tweens with CSS transitions, so movement looks continuous.

The two roles only talk through Redis and the database, so each scales horizontally on its own.

## Layout

| Path | Contents |
|---|---|
| [`docs/protocol.md`](docs/protocol.md) | MQTT topics, QoS, command state machine, desired/reported config sync |
| [`docs/schemas/`](docs/schemas/) | JSON Schema for every message (the authoritative spec) |
| [`docs/decisions/`](docs/decisions/) | Architecture decision records: why Mosquitto + IoT Core, why Node.js for the backend |
| [`db/migrations/`](db/migrations/) | Database schema (hypertable, compression, retention, per-minute continuous aggregate, commands and audit log) |
| [`infra/mosquitto/`](infra/mosquitto/) | Broker config and an ACL that binds topics to the clientId |
| [`infra/terraform/`](infra/terraform/), [`deploy/aws/`](deploy/aws/) | AWS deployment: IoT Core things, certificates and policies, EC2, budget alerts; production compose file ([guide](docs/deploy-aws.md)) |
| [`packages/protocol/`](packages/protocol/) | TypeScript types and topic helpers shared by frontend, backend and simulator |
| [`simulator/`](simulator/) | Robot dog simulator and the `fleetctl` dev tool |
| [`backend/`](backend/) | Backend: MQTT ingest, REST API, WebSocket push |
| [`web/`](web/) | React frontend: live site map, robot list and details, events (responsive, works on phones) |

## Quick start

Requires Docker and Node.js 22 or later.

```bash
cp .env.example .env
docker compose up -d          # Mosquitto, TimescaleDB, Redis (tables are created by the backend on startup)
npm install
npm test                      # simulator and backend tests (backend integration tests create a separate pawfleet_test database)

npm run dev:backend           # backend at http://localhost:3000 (terminal 1)
npm run sim                   # start 10 robot dogs (terminal 2)
npm run dev:web               # frontend at http://localhost:5173 (terminal 3)
```

Open http://localhost:5173 to watch the robots patrol the floor plan. You can also watch the raw MQTT messages: `npm run fleetctl -- watch dog-003`.

### REST API

| Path | Contents |
|---|---|
| `GET /api/site` | Site floor plan, patrol routes, charging docks |
| `GET /api/robots` | All robots with live state |
| `GET /api/robots/:id` | One robot's details and config (desired / reported) |
| `GET /api/robots/:id/track?minutes=5` | Recent track (read from TimescaleDB) |
| `GET /api/events?robotId=&limit=` | Recent events |
| `POST /api/robots/:id/commands` | Send a command, e.g. `{"type":"pause"}` or `{"type":"set_speed","params":{"speed":1.2}}`; returns 202 with the command status |
| `GET /api/robots/:id/commands` | This robot's recent commands and results |
| `GET /api/commands/:id` | One command's status |
| `GET /api/commands/stats?minutes=10` | Counts per status, average attempts, result latency p50/p99 |
| `POST /api/fleet/estop` | Fleet e-stop (no body = every online robot; or pass `robotIds`) |
| `POST /api/fleet/return-to-dock` | Recall: send every online robot that can accept it (or `robotIds`) back to its own dock |
| `GET` / `POST /api/missions` | Saved patrol routes; POST `{"name","waypoints":[{x,y}…],"loop"}` (1–100 points, all inside the site) |
| `DELETE /api/missions/:id` | Delete a route |
| `POST /api/missions/:id/assign` | `{"robotIds":[…]}`: one tracked `start_mission` command per robot plus a mission run each |
| `GET /api/missions/:id/runs` | Latest run per robot: pending → running → completed / aborted, or failed if the robot refused |
| `GET` / `POST /api/demo/simulator` | Demo only (needs `SIM_CONTROL_URL`): fleet size, battery time scale, packet loss, latency, proxied to the simulator control API. A fleet above 10 robots shrinks back after 15 minutes |
| `GET` / `PUT /api/robots/:id/config` | Config desired / reported and sync state; PUT takes only the fields to change |
| `GET /api/metrics` | Messages per second, end-to-end latency p50/p95/p99, batch writer state, dispatcher stats, WebSocket push stats |
| `WS /ws` | Sends a snapshot on connect, then deltas, events, command status and config changes; send `{"type":"subscribe","robots":["dog-001"]}` to receive only some robots |

### Command reliability test

```bash
npm run reliability -w backend -- --commands 200 --drop 0.2 --latency 200
```

Sends 200 commands to every online robot through the real REST API while turning on packet loss and latency via the simulator control API,
then compares "times the robots actually executed" with "commands the cloud recorded as completed". Results on a dev machine (10 robots, 20 s validity per command):

| Loss / latency | Result | Attempts | Command → result | Duplicates blocked by robots | Executed = completed |
|---|---|---|---|---|---|
| 0% / 0 ms | 200 completed | all 1 | p50 48 ms, p99 63 ms | 0 | 200 = 200 |
| 20% / ≤200 ms | 200 completed | 67% once, at most 6 | p50 275 ms, p99 8.5 s | 55 | 200 = 200 |
| 40% / ≤200 ms | 200 completed | at most 13 | p50 2.3 s, p99 18.8 s | 141 | 200 = 200 |

The first version marked 3 commands as timed out at 40% loss even though the robots had executed them (their result acks kept getting dropped).
The fix is to keep resending for 10 s after expiry to "ask for the result": the robot dedups before checking expiry, so it resends the original result (see `docs/protocol.md`).

See [docs/deploy-aws.md](docs/deploy-aws.md) for the AWS deployment (EC2 in Tokyo with Terraform; Mosquitto or AWS IoT Core as the broker).

The simulator can also run in a container: `docker compose --profile sim up -d`.

### Sending commands over MQTT directly (`fleetctl` debug tool)

```bash
npm run fleetctl -- cmd dog-003 pause
npm run fleetctl -- cmd dog-003 resume
npm run fleetctl -- cmd dog-003 set_speed '{"speed":0.6}'
npm run fleetctl -- cmd dog-003 estop
npm run fleetctl -- config dog-003 '{"patrolSpeed":0.8,"returnBatteryThreshold":30}'
```

Normally commands go through the web UI or the REST API. `fleetctl` bypasses the backend and publishes MQTT as the backend would, to test the robot side on its own. Its resend logic matches the backend dispatcher: send → wait for ack → resend with the same commandId on timeout → timed_out if still no result at expiry.

### Fault injection ("break it on purpose")

The simulator serves a control API on `localhost:8090`:

```bash
curl -XPOST localhost:8090/faults -d '{"dropRate":0.2,"latencyMs":300}'   # 20% packet loss + up to 300 ms latency
curl -XPOST localhost:8090/faults -d '{"disconnectRatePerMin":0.05}'      # each robot has a 5% chance per minute of a sudden disconnect
curl -XPOST localhost:8090/disconnect -d '{"count":3}'                    # drop 3 robots now (triggers the Last Will)
curl -XPOST localhost:8090/fleet -d '{"robotCount":1000}'                 # grow to 1000 robots live (about 50 new connections a second)
curl -XPOST localhost:8090/battery -d '{"batteryTimeScale":10}'          # batteries drain and charge 10x faster (watch auto-return)
curl -XPOST localhost:8090/speed -d '{"simSpeed":5}'                      # run the whole simulation 5x faster (1-20)
curl -XPOST localhost:8090/chaos -d '{"chaos":"high"}'                    # off | low | high: obstacles, sensor faults, falls, disconnects
curl localhost:8090/stats
docker compose restart mosquitto                                          # restart the broker and watch the fleet reconnect
```

Large load-test batches (e.g. `ROBOT_COUNT=1000 ROBOT_ID_PREFIX=load CONTROL_PORT=8091 npm run sim`) are auto-registered by the backend;
afterwards, `scripts/remove-sim-robots.sh load 1000` clears their data from the broker, Redis and the database.

## Simulator settings (environment variables)

| Variable | Default | Description |
|---|---|---|
| `ROBOT_COUNT` | 10 | Number of robots |
| `ROBOT_ID_PREFIX` / `ROBOT_ID_OFFSET` | `dog` / 1 | ID format `dog-001` |
| `AUTO_PATROL` | true | Patrol the default routes in a loop after startup |
| `BATTERY_TIME_SCALE` | 1 | Speeds up battery drain and charging alike; set to 10 to demo auto-return and recharge within a minute or two (also adjustable live from the web demo controls) |
| `FALL_RATE_PER_HOUR` | 0.5 | Chance per robot per hour of falling (recovers automatically after 8 s); used when chaos is off |
| `SIM_SPEED` | 1 | Simulation clock multiplier (movement, missions, battery, chaos); also adjustable live |
| `CHAOS` | off | `off`, `low` or `high`. Low: about 12 obstacles, 4 sensor faults and 2 falls per robot per hour, speed jitter ±10%, 1% chance of a disconnect per minute. High: 40 / 12 / 6 per hour, ±20%, 5% |
| `DROP_RATE` / `LATENCY_MS` / `DISCONNECT_RATE` | 0 | Initial fault injection values (changeable later through the control API) |
| `KEEPALIVE_SEC` | 10 | MQTT keepalive; decides how soon a silent disconnect is detected |
| `STARTUP_SPREAD_MS` | robots × 20, max 10 s | Spreads out initial connections so they do not all arrive at once |

## Verified behavior

Measured on a dev machine (local Mosquitto in Docker):

| Scenario | Result |
|---|---|
| Normal command | `received` → `completed`, about 50 ms |
| State does not allow it (`resume` while patrolling) | `rejected / invalid_state` |
| Config beyond hardware limits (`telemetryIntervalMs: 50`) | Other fields applied; that field listed in `reported.rejected` |
| 30% packet loss + 300 ms latency, 4 commands in a row | All eventually `completed`, at most 3 attempts; resends never run twice |
| Publishing to dog-002's topic as dog-001 | Blocked by the ACL; subscribers never see it |
| 2 robots disconnect suddenly | The broker sends the Last Will at once (`reason: lwt`); they reconnect with backoff within 1 s |
| Broker restart | All 10 robots reconnect within 2 s |
| 1000 robots, 1 telemetry message per robot per second | All connected, about 1,000 msg/s; simulator about 130 MB RAM, Mosquitto about 15 MB |

Step 2 (backend and frontend) measurements:

| Scenario | Result |
|---|---|
| 20 robots, with falls and low battery | Map moves live; events are deduplicated, stored and pushed to the browser immediately |
| End-to-end latency at 20 robots (robot sends → backend receives) | p50 1 ms, p99 44 ms |
| 1000 robots through the full backend | About 1,020 msg/s all stored, latency p50 4 ms, p99 11 ms; about 480 rows per batch, 7 ms per INSERT; backend about 150 MB RAM |
| Push volume to one browser at 1000 robots | 2 pushes per second, about 500 robots each, about 218 KB/s (delta encoding or viewport-only pushes could come later) |
| 3 robots disconnect suddenly | The database records the `lwt` offline and the reconnect; retained snapshots are not mistaken for connect/disconnect history when the backend restarts |

These are single runs on a dev machine (local Docker). Proper load testing (ramping up to find the limit, bottleneck analysis) is step 6.

## Scaling the fleet live

The demo bar under the map switches the simulated fleet between 10, 100, 500 and 1000 robots while everything runs. Every robot is its own MQTT connection
with its own Last Will, publishing telemetry once a second. Robots removed when the fleet shrinks go offline gracefully and clear their retained status,
and the backend drops them from the live view (their history stays). Measured with `/api/metrics` about 45 s after each change:

| Robots | Where | MQTT messages / s | Robot → cloud latency p50 / p99 | Rows dropped |
|---|---|---|---|---|
| 100 | dev machine (4 vCPU, local Docker) | 100 | 1 / 6 ms | 0 |
| 500 | dev machine | 496 | 3 / 7 ms | 0 |
| 1000 | dev machine | 1000 | 10 / 18 ms | 0 |
| 100 | AWS EC2 t4g.small (2 vCPU, 2 GB), Tokyo | 99 | 2 / 57 ms (right after a restart) | 0 |
| 500 | AWS EC2 t4g.small | 500 | 4 / 9 ms | 0 |
| 1000 | AWS EC2 t4g.small | 1000 | 11 / 27 ms | 0 |

On the t4g.small at 1000 robots, each container stayed under 8% CPU (backend 6.5%, simulator 7.3%, Mosquitto 2.2%, PostgreSQL 3.4%, as `docker stats` reports them),
the whole machine used 679 MB of memory with no swap, the load average was 0.52, and no container restarted. That is within the instance's sustained CPU baseline,
so the platform is nowhere near its limit at this size; finding the real ceiling is step 6.

![1000 robots on the map](docs/images/fleet-1000.png)

## Floors, path planning and chaos

- **Floors**: 1F has two buildings with doors, racks and the charging area; 2F has rack rows in both buildings. Each building has an elevator. Telemetry carries `floor`, it is stored with every row, and the map shows one floor at a time with a robot count per floor.
- **Path planning**: robots never walk through walls. One shared module (`packages/protocol/src/nav.ts`) builds a 0.5 m occupancy grid per floor, runs A* (8-connected, no corner cutting) and smooths the result. The simulator uses it to move, the backend uses it to reject waypoints on walls or racks, and the web UI uses it to preview the real path while you draw a route. Paths are cached per start/goal cell, so 1000 robots plan cheaply.
- **Chaos**: Off / Low / High in the demo bar. Robots stop for obstacles, slow down on sensor faults, fall, and drop their connection at random, and their speed varies per leg, so no two runs look the same. Every incident is a normal event in the feed and the database.
- **Sim speed**: 1/2/5/10× makes the whole simulation run faster, so a robot's route and missions are easy to follow in a short demo.
- **Trail**: the selected robot's trail covers the last 2 minutes on the floor being shown and fades with age, so an old trip to the dock does not look like the current path.
- **Removed robots stay removed**: when the fleet shrinks under packet loss or latency, late telemetry from removed robots still goes into history but no longer brings them back to the live view, and every resize also clears offline robots the simulator no longer runs.

## Design highlights (summary; details in `docs/protocol.md`)

- **QoS**: telemetry is QoS 0 (the next second fills the gap); events, commands and acks are QoS 1 plus application-level ID dedup; no QoS 2 (IoT Core does not support it).
- **Command reliability**: commandId stays the same on resend, robots dedup with an LRU, late commands are dropped by `expiresAt`, and e-stop ignores expiry and state.
- **Persistent sessions**: robots connect with `clean: false`, so the broker keeps commands while they are offline and delivers them on reconnect; `expiresAt` then decides whether they still run.
- **Disconnects**: a retained Last Will marks the robot offline; reconnects use exponential backoff with full jitter, capped at 30 s.
- **Config sync**: desired and reported are both retained and carry a monotonically increasing version, the same idea as AWS IoT Device Shadow.
- **Data**: telemetry goes into a TimescaleDB hypertable, compressed after 7 days and dropped after 90; charts read a per-minute continuous aggregate, and the delivery rate is estimated from the seq span.
- **Security**: no anonymous MQTT; the ACL binds topics to the clientId, and the backend also checks that the payload's robotId matches the topic; the audit log is append-only.
- **Untrusted input**: every incoming MQTT message is validated against `docs/schemas` and invalid ones are counted and dropped; stale telemetry arriving out of order still goes into history but never overwrites the latest position.
- **Backpressure**: when the database slows down, telemetry is buffered in memory (up to 50,000 rows; beyond that the oldest are dropped and counted); a browser on a slow network skips a push round and gets the latest state in the next one.
- **Retained messages vs shared subscriptions**: MQTT 5 does not deliver retained messages to shared subscriptions, so on startup the backend uses a normal subscription
  (with a subscription identifier) to read the online-status snapshot once, then unsubscribes.
- **Command dispatch backed by the database**: the API only inserts into `commands` and wakes the dispatcher; the dispatcher scans, resends and times out with `FOR UPDATE SKIP LOCKED`,
  so it can run as several instances and pick up after a restart. Robots dedup by commandId, so resending is always safe (at-least-once delivery + idempotent execution ≈ exactly-once effect).
- **E-stop**: highest priority, 500 ms resend interval, and the robot ignores its expiry; the web UI has a fleet e-stop (two clicks to confirm, no browser dialog).
  Releasing an e-stop never makes a robot move by itself: one that was on a job comes back **paused** with its mission and waypoint kept, and an operator presses Resume to continue from there (or sends it back to its dock).
- **Missions**: a route is saved once and assigned to many robots; each assignment is an ordinary tracked `start_mission` command (same resend/dedup path) plus a `mission_runs` row that robot events move forward.
  Live progress comes from telemetry (`missionId` + `waypointIndex`), so the UI needs no extra polling. A robot that is already patrolling switches to the new route and logs `mission_aborted` (`replaced`).
- **Charging docks**: each robot reports its own dock in its online status, so the map knows which dock belongs to whom without a lookup table in the cloud.
- **The gap in Last Will**: a crashed broker sends no Last Will, so the backend marks a robot offline on its own after 60 s without messages.
- **Database migrations**: the backend runs `db/migrations` in order on startup, with an advisory lock so several instances never run them at once;
  TimescaleDB continuous aggregates cannot be created inside a transaction, so such files are marked `migrate:no-transaction` and run statement by statement.
- **SVG instead of Leaflet for the map**: the patrol site is an indoor floor plan in meters, so SVG uses the same coordinate system directly with no lat/long projection.

## Roadmap

1. ✅ Foundation: Docker Compose, protocol and schemas, database, simulator
2. ✅ Thinnest end-to-end path: backend telemetry ingest → TimescaleDB and Redis → WebSocket → React map
3. ✅ Commands and config: backend command state machine, resend scheduling, config reconciliation UI, fleet e-stop, reliability test
4. 3D pose viewer (about 2–3 days): click a robot to open a 3D view (React Three Fiber) with a simplified quadruped model;
   the simulator adds body tilt (roll / pitch) and the joint angles of all four legs to telemetry, so a fall shows the body tipping over
5. ✅ Missions (route planning on the map, multi-robot assignment, progress); next: history charts, JWT login with three roles, audit log
6. Load testing and numbers: 1000 robots, fault injection, p50/p99
7. Move to AWS: Terraform, IoT Core, TLS, GitHub Actions
8. Packaging: architecture diagram, demo video
