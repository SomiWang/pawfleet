# PawFleet robot protocol (v1)

All traffic between robots and the cloud goes over MQTT (Mosquitto locally, AWS IoT Core in the cloud). Payloads are JSON,
and every message type has a JSON Schema ([`docs/schemas/`](schemas/)). The backend follows this spec whatever language it is written in,
and the simulator tests validate the messages they produce against the same schemas.

## Identity and permissions

- `robotId` is also the MQTT `clientId`, format `^[a-z0-9][a-z0-9-]{1,62}$`, e.g. `dog-001`.
- The broker ACL binds topics to the clientId: a robot may only publish to `fleet/{its own clientId}/...` and only subscribe to its own `cmd` and `config/desired`
  (Mosquitto uses `%c`, AWS IoT Core policies use `${iot:ClientId}`; see [`infra/mosquitto/acl`](../infra/mosquitto/acl)).
- When the same clientId connects twice, the broker kicks the old connection, which also guarantees one connection per robot.

## Topics

| Topic | Direction | QoS | Retained | Rate | Schema |
|---|---|---|---|---|---|
| `fleet/{robotId}/telemetry` | robot → cloud | 0 | no | once per second by default | [telemetry](schemas/telemetry.schema.json) |
| `fleet/{robotId}/status` | robot → cloud | 1 | yes | on connect and disconnect | [status](schemas/status.schema.json) |
| `fleet/{robotId}/event` | robot → cloud | 1 | no | when an event happens | [event](schemas/event.schema.json) |
| `fleet/{robotId}/cmd` | cloud → robot | 1 | no | when a user sends a command | [command](schemas/command.schema.json) |
| `fleet/{robotId}/cmd/ack` | robot → cloud | 1 | no | 1–2 per command | [command-ack](schemas/command-ack.schema.json) |
| `fleet/{robotId}/config/desired` | cloud → robot | 1 | yes | when config changes | [config-desired](schemas/config-desired.schema.json) |
| `fleet/{robotId}/config/reported` | robot → cloud | 1 | yes | after applying config and on every connect | [config-reported](schemas/config-reported.schema.json) |

The backend should use shared subscriptions to spread the load, e.g. `$share/ingest/fleet/+/telemetry`, so ingest workers scale horizontally.

### QoS trade-offs

- **Telemetry uses QoS 0**: one message per second, so a lost one is replaced by the next. QoS 1 would double the packets and state on both the broker and the robot, which is costly at 1000 robots.
- **Events, commands and acks use QoS 1**: they must not be lost but may be duplicated, so each carries an ID (`eventId`, `commandId`) and the receiver dedups.
- **No QoS 2**: IoT Core does not support it, and application-level dedup is cheaper than the QoS 2 four-way handshake.

## Connect, disconnect and reconnect

1. On connect the robot sets a Last Will: `fleet/{id}/status`, `{"online":false,"reason":"lwt"}`, QoS 1, retained.
2. Once connected it publishes `status` `{"online":true,"reason":"connected"}` (retained) and its current `config/reported` (retained), then subscribes to `cmd` and `config/desired`.
3. keepalive defaults to 10 s; when a robot drops silently, the broker sends the Last Will after about 1.5 × keepalive (about 15 s) and the robot turns offline on the map.
4. A clean shutdown publishes `{"online":false,"reason":"graceful"}` before disconnecting, so "shut down" and "lost" can be told apart.
   When the broker itself crashes nobody sends the Last Will, so the backend has its own check: 60 s without any message marks the robot offline (`reason = timeout`).
5. After a disconnect, robots reconnect with exponential backoff and full jitter: `delay = random(0, min(30s, 1s × 2^n))`, so the whole fleet never reconnects at once and overwhelms the broker.
6. Because `config/desired` is retained, a reconnecting robot gets the latest config as soon as it subscribes, and the cloud does not need to resend it.

## Commands (cmd)

### Fields

- `commandId`: UUID. **Unchanged on resend**; the robot dedups by it.
- `issuedAt` / `expiresAt`: if `now > expiresAt` when the robot receives it, the robot answers `rejected` / `expired` and does not run it.
  For example, if "start mission" arrives 30 s late, conditions on site may have changed, so it is better for the user to send it again.
- `priority`: `estop` is always `emergency`. **E-stop ignores expiry** (a late e-stop should still stop the robot) and is not limited by states such as `paused`.
- `attempt`: send attempt number, for observation only.

### Robot-side handling order

```
cmd received
 ├─ commandId in the recently handled list (LRU, 1000 entries)? → resend the last result ack (duplicate=true), do not run again
 ├─ not estop and already expired?                             → ack rejected / expired
 ├─ ack received first
 ├─ state does not allow it (e.g. resume while e-stopped)?     → ack rejected / invalid_state or estopped
 └─ run → ack completed or failed
```

### Cloud state machine (backend)

```
          publish             ack received          ack completed
 queued ─────────► sent ─────────────────► received ─────────────► completed
                    │  ▲                       │
 retry interval,    │  │ resend (attempt+1)     ├──► failed
 not yet expired    └──┘                       └──► rejected
                    │
                    └── still no result at expiresAt + 10 s ──► timed_out
```

- Default resend interval: 2 s for normal commands, 500 ms for e-stop. When `received` has arrived but the result ack has not, the command is also resent every 2 s,
  and the robot dedups and resends its last result.
- **Asking for the result for 10 s after expiry**: the robot "dedups first, then checks expiry", so a command resent after expiry gets its original result if it ran,
  or `rejected / expired` (definitely not run) if it never arrived. `timed_out` therefore only means "the robot was unreachable the whole time and the outcome is unknown".
  A real result that arrives after the timeout is still accepted.
- The dispatcher scans the table with `FOR UPDATE SKIP LOCKED`, so several backend instances never send the same round twice; after a backend restart the next instance takes over.
- Every command status is stored in the `commands` table (see [`db/migrations`](../db/migrations)), so the UI can show each command's final result.

### Command types

| type | params | Allowed robot states |
|---|---|---|
| `pause` | — | patrolling, returning |
| `resume` | — | paused |
| `return_to_dock` | — | any except estopped, fault |
| `estop` | — | any state |
| `release_estop` | — | estopped. Never moves the robot by itself: if it was patrolling or returning it comes back **paused** with its mission and waypoint kept (send `resume` to continue, or `return_to_dock` / `cancel_mission`); if it was charging it keeps charging; otherwise idle |
| `set_speed` | `{ "speed": 0.1–3.0 }` | any except estopped, fault |
| `start_mission` | `{ "missionId", "waypoints": [{x,y}...], "loop"?: bool, "floor"?: int }` | idle, patrolling, paused, charging (battery must be above the return threshold). Waypoints are on `floor` (default 1) and must be open floor; the robot plans its own path between them around walls and racks, taking the elevator if it is on another floor. A running mission is replaced (event `mission_aborted`, reason `replaced`) |
| `cancel_mission` | — | patrolling, paused (returns to idle) |

## Config (desired / reported)

The same idea as AWS IoT Device Shadow:

1. The cloud publishes `config/desired` (retained) with a monotonically increasing `version`.
2. The robot ignores a desired whose `version` is not newer than the one it already applied. Otherwise it checks each field against its hardware limits, applies the valid fields,
   and publishes `config/reported` (retained) with the same `version`, listing rejected fields in `rejected`.
3. The backend compares `desired.version == reported.version` to decide whether they are in sync; the UI shows "Syncing" until they match.
4. The new cloud version = max(desired, reported) + 1, so a robot that already applied a newer version (e.g. set earlier by another tool) does not ignore the new config as stale.
5. If a desired has been published and the robot is online but has not reported the same version within 5 s, the dispatcher publishes it again; while the robot is offline it is not republished (it is retained, so the robot gets it on connect).

## Coordinate system

Site floor plan in meters, origin at the top left, x to the right, y down; `heading` is in degrees, 0 = facing +x, increasing clockwise.
The simulator's default site is 120 m × 80 m ([`packages/protocol/src/site.ts`](../packages/protocol/src/site.ts), shared by the frontend and the simulator).

## Floors and navigation

- Telemetry carries `floor` (1 = ground floor). Positions are always in site meters; `floor` says which plan they belong to.
- The site model (`@pawfleet/protocol/site`) and the planner (`@pawfleet/protocol/nav`) are shared by the simulator, the backend (mission validation) and the web UI (route preview), so all three agree on what is walkable.
- Planning uses a 0.5 m occupancy grid per floor with walls and racks inflated by the robot radius (0.6 m), A* with 8 neighbours and no corner cutting, then string-pulling to drop needless corners. Crossing floors goes through the elevator of the building the upper-floor point is in (about 6 s ride).
- Chaos events: `obstacle_detected` / `obstacle_cleared` (the robot stops a few seconds), `sensor_fault` / `sensor_recovered` (warning, the robot moves at half speed). They are raised by the simulator's chaos level and stored like any other event.
