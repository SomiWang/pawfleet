import { useEffect, useState, type ReactNode } from 'react';

interface Metrics {
  broker?: 'mosquitto' | 'iot-core';
  deployment?: string;
  ingest: {
    messagesPerSec: number;
    latencyMs: { p50: number | null; p99: number | null };
    writer: { written: number; droppedOverflow: number };
    counters: { invalid: number; duplicateEvents: number };
    trackedRobots: number;
  } | null;
  commands: { published: number; retries: number; duplicateAcks: number; timedOut: number; roundTripMs: { p50: number | null; p99: number | null } } | null;
  ws: { clients: number; pushedMessages: number; skippedSlowClient: number };
}

/** Live numbers from /api/metrics, refreshed every 2 s while the page is open */
function useMetrics(): Metrics | null {
  const [m, setM] = useState<Metrics | null>(null);
  useEffect(() => {
    let stop = false;
    const load = () =>
      fetch('/api/metrics')
        .then((r) => (r.ok ? r.json() : null))
        .then((x: Metrics | null) => !stop && x && setM(x))
        .catch(() => {});
    void load();
    const t = window.setInterval(load, 2000);
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, []);
  return m;
}

const fmt = (n: number | undefined) => (n == null ? '—' : n.toLocaleString('en-US'));

/**
 * Architecture page: the components that are actually running, how data flows between them,
 * and the reliability rules on each path, with live numbers from the backend.
 */
export function Architecture() {
  const m = useMetrics();
  const iot = m?.broker === 'iot-core';
  const cloud = m?.deployment === 'aws-ec2';

  return (
    <div className="arch">
      <section className="arch-stats" aria-label="Live numbers">
        <Stat label="Robots tracked" value={fmt(m?.ingest?.trackedRobots)} />
        <Stat label="MQTT messages / s" value={fmt(m?.ingest?.messagesPerSec)} />
        <Stat label="Robot → cloud latency" value={m?.ingest?.latencyMs.p50 != null ? `p50 ${m.ingest.latencyMs.p50} · p99 ${m.ingest.latencyMs.p99} ms` : '—'} />
        <Stat label="Telemetry rows written" value={fmt(m?.ingest?.writer.written)} />
        <Stat label="Command round trip" value={m?.commands?.roundTripMs.p50 != null ? `p50 ${m.commands.roundTripMs.p50} · p99 ${m.commands.roundTripMs.p99} ms` : 'no commands yet'} />
        <Stat label="Command resends / timeouts" value={m?.commands ? `${fmt(m.commands.retries)} / ${fmt(m.commands.timedOut)}` : '—'} />
        <Stat label="Browsers connected" value={fmt(m?.ws.clients)} />
        <Stat label="Running on" value={m ? `${cloud ? 'AWS EC2 Tokyo' : 'local Docker'} · ${iot ? 'AWS IoT Core' : 'Mosquitto'}` : '—'} />
      </section>

      <figure className="arch-figure">
        <svg viewBox="0 0 1200 640" role="img" aria-label="PawFleet architecture diagram">
          <defs>
            <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" className="arch-arrowhead" />
            </marker>
          </defs>

          {/* Cloud frame */}
          <rect x={190} y={16} width={800} height={500} rx={14} className="arch-frame" />
          <text x={208} y={42} className="arch-frame-label">
            AWS ap-northeast-1 (Tokyo) · one EC2 t4g.small running docker compose
          </text>
          <text x={208} y={62} className="arch-note">
            Terraform: EC2 + Elastic IP, security group 80/443 only (no SSH, admin through SSM), IAM role,
          </text>
          <text x={208} y={78} className="arch-note">
            secrets in SSM Parameter Store, budget alert; IoT Core things and certificates when that broker is chosen
          </text>

          <Box x={10} y={180} w={150} h={120} title="Robot dogs × N" tone="robot">
            <tspan x={85} dy={22}>simulated fleet,</tspan>
            <tspan x={85} dy={16}>one MQTT connection</tspan>
            <tspan x={85} dy={16}>each; dedup by id</tspan>
          </Box>

          <Box x={215} y={170} w={190} h={150} title="MQTT 5 broker" tone="broker">
            <tspan x={310} dy={26} className={iot ? 'arch-dim' : 'arch-on'}>{iot ? '○' : '●'} Mosquitto (on EC2)</tspan>
            <tspan x={310} dy={16} className="arch-small">password + ACL per clientId</tspan>
            <tspan x={310} dy={26} className={iot ? 'arch-on' : 'arch-dim'}>{iot ? '●' : '○'} AWS IoT Core</tspan>
            <tspan x={310} dy={16} className="arch-small">X.509 certificate per robot</tspan>
          </Box>

          <Box x={455} y={100} w={230} h={150} title="backend · ingest role" tone="backend">
            <tspan x={570} dy={24}>validate each message (schema)</tspan>
            <tspan x={570} dy={17}>batch writes: 500 ms / 1000 rows</tspan>
            <tspan x={570} dy={17}>latest state → Redis every 250 ms</tspan>
            <tspan x={570} dy={17}>command dispatcher (SKIP LOCKED)</tspan>
            <tspan x={570} dy={17}>resend 2 s, e-stop 0.5 s</tspan>
          </Box>
          <text x={570} y={300} className="arch-note" textAnchor="middle">
            one codebase: ROLE = ingest | api | all
          </text>
          <Box x={455} y={350} w={230} h={130} title="backend · api role" tone="backend">
            <tspan x={570} dy={24}>REST (Fastify): commands,</tspan>
            <tspan x={570} dy={17}>config, missions, history</tspan>
            <tspan x={570} dy={17}>WebSocket: changed robots</tspan>
            <tspan x={570} dy={17}>only, merged every 500 ms</tspan>
          </Box>

          <Box x={735} y={100} w={230} h={90} title="Redis" tone="store">
            <tspan x={850} dy={24}>live state per robot</tspan>
            <tspan x={850} dy={17}>pub/sub: state, events, commands</tspan>
          </Box>
          <Box x={735} y={220} w={230} h={110} title="PostgreSQL + TimescaleDB" tone="store">
            <tspan x={850} dy={24}>telemetry hypertable</tspan>
            <tspan x={850} dy={17}>compressed at 7 d, kept 90 d</tspan>
            <tspan x={850} dy={17}>commands · missions · audit log</tspan>
          </Box>
          <Box x={735} y={380} w={230} h={80} title="Caddy" tone="edge">
            <tspan x={850} dy={24}>automatic HTTPS, basic auth</tspan>
            <tspan x={850} dy={17}>serves the web app</tspan>
          </Box>

          <Box x={1030} y={370} w={160} h={100} title="Browser" tone="robot">
            <tspan x={1110} dy={22}>React + SVG map</tspan>
            <tspan x={1110} dy={16}>phone or desktop</tspan>
          </Box>

          <Arrow d="M160,225 L215,225" />
          <Arrow d="M215,285 L160,285" />
          <Label x={187} y={217}>up</Label>
          <Label x={187} y={302}>down</Label>

          <Arrow d="M405,215 C432,212 430,160 455,160" />
          <Label x={428} y={150}>$share</Label>
          <Arrow d="M455,225 C430,228 432,280 405,282" />

          <Arrow d="M685,140 L735,140" />
          <Arrow d="M685,215 C712,215 708,268 735,270" />

          <Arrow d="M770,190 C730,260 725,375 685,390" />
          <Arrow d="M735,315 C705,335 712,420 685,430" />

          <Arrow d="M685,455 L735,430" both />
          <Arrow d="M965,420 L1030,420" both />
          <Label x={997} y={442}>HTTPS</Label>
          <Label x={997} y={456}>WSS</Label>

          <g className="arch-legend" transform="translate(20,560)">
            <text className="arch-legend-title">Robot → cloud (up)</text>
            <text y={20}>telemetry 1 Hz · QoS 0 (the next one fills a gap)</text>
            <text y={38}>events, command acks · QoS 1 + id dedup</text>
            <text y={56}>status · retained, Last Will on disconnect</text>
          </g>
          <g className="arch-legend" transform="translate(470,560)">
            <text className="arch-legend-title">Cloud → robot (down)</text>
            <text y={20}>commands · QoS 1, same commandId on every resend</text>
            <text y={38}>config/desired · retained and versioned (device shadow)</text>
            <text y={56}>expired commands are refused, except e-stop</text>
          </g>
        </svg>
      </figure>

      <section className="arch-cards">
        <Card title="1 · Telemetry path">
          Robot publishes <code>fleet/&#123;id&#125;/telemetry</code> at QoS 0 (the next second fills a gap). The broker spreads messages across ingest
          instances through a shared subscription. Ingest validates the JSON Schema, drops anything malformed or claiming another robot&apos;s id,
          batch-writes to TimescaleDB and pushes the latest state to Redis. The api role sends each browser only the robots that changed in the last 500 ms.
        </Card>
        <Card title="2 · Command path (ack, resend, dedup)">
          The API only inserts the command into PostgreSQL and wakes the dispatcher, so a restart loses nothing. The dispatcher publishes at QoS 1 and
          resends with the <em>same</em> commandId until the robot acks; the robot dedups by id, so a resend never runs twice. Late commands are rejected
          by <code>expiresAt</code>, except e-stop. At 40% packet loss, executed = completed for 200/200 commands.
        </Card>
        <Card title="3 · Disconnects">
          Robots connect with a persistent session, so the broker keeps their commands while they are away. A drop triggers the retained Last Will
          (offline); reconnects back off exponentially with jitter. If the broker itself dies there is no Last Will, so the backend marks a robot offline
          after 60 s of silence.
        </Card>
        <Card title="4 · Config and missions">
          Config works like a device shadow: the cloud publishes a retained, versioned <em>desired</em>; the robot applies what its hardware allows and
          reports back, and the UI shows synced or rejected. A mission is saved once and assigned to many robots as ordinary tracked commands;
          progress comes from telemetry (mission id + waypoint).
        </Card>
      </section>
    </div>
  );
}

function Box({
  x, y, w, h, title, tone, children,
}: {
  x: number; y: number; w: number; h: number; title: string; tone: string; children: ReactNode;
}) {
  return (
    <g className={`arch-box arch-${tone}`}>
      <rect x={x} y={y} width={w} height={h} rx={10} />
      <text x={x + w / 2} y={y + 22} className="arch-title" textAnchor="middle">
        {title}
      </text>
      <text x={x + w / 2} y={y + 22} className="arch-body" textAnchor="middle">
        {children}
      </text>
    </g>
  );
}

function Arrow({ d, both = false }: { d: string; both?: boolean }) {
  return <path d={d} className="arch-arrow" markerEnd="url(#arrow)" markerStart={both ? 'url(#arrow)' : undefined} />;
}

function Label({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  return (
    <text x={x} y={y} className="arch-label" textAnchor="middle">
      {children}
    </text>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="arch-stat">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="arch-card">
      <h3>{title}</h3>
      <p>{children}</p>
    </article>
  );
}
