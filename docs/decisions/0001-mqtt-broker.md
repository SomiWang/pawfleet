# ADR 0001: MQTT broker: Mosquitto (local) + AWS IoT Core (cloud)

- Status: accepted (2026-12-14)
- Supersedes: EMQX in the first draft of the plan

## Context

The platform needs an MQTT broker for hundreds to thousands of robots. The first draft picked EMQX (feature-rich, with built-in shared subscriptions and a dashboard),
but EMQX is made by a company based in China; the target customers stress security and data residency, so the supply chain origin is itself part of the evaluation.

## Decision

- **Local development and demos**: Eclipse Mosquitto 2 (Eclipse Foundation, open source, lightweight), started with one Docker command.
- **Cloud**: AWS IoT Core, one X.509 certificate per robot, with policies that restrict topics by `${iot:ClientId}`.
- **Hybrid edge/cloud (stretch goal)**: an on-site Mosquitto acts as the edge broker and bridges selected topics to IoT Core;
  control on site keeps working while the internet is down and syncs again once it is back.

## Why both work

The protocol uses only the common subset of MQTT 3.1.1 / 5: QoS 0/1, retained messages, Last Will, shared subscriptions (`$share/`).
QoS 2 (unsupported by IoT Core) and broker-specific features are deliberately avoided. Topics and ACLs map one to one between the two:

| Requirement | Mosquitto | AWS IoT Core |
|---|---|---|
| A robot may only write its own topics | ACL `pattern write fleet/%c/telemetry` | policy `iot:Publish` on `topic/fleet/${iot:ClientId}/telemetry` |
| Identity | username and password (development) | X.509 certificate |
| Config sync | retained `config/desired`, `config/reported` | the same, or Device Shadow |

## Trade-offs

- Mosquitto is single-threaded and does not cluster; one instance handles tens of thousands of connections, which is plenty for this project, but it is not a high-availability production setup. Production uses IoT Core.
- IoT Core bills by connection minutes and message count (1000 robots at one telemetry message per second is about 86.4 million messages a day), so load tests run against local Mosquitto,
  the cloud is used for feature demos only, and the README estimates production costs.
