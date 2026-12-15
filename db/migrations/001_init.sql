-- migrate:no-transaction (continuous aggregates cannot be created inside a transaction)
-- PawFleet initial database schema (PostgreSQL 16 + TimescaleDB), applied by the backend's migration runner on startup (backend/src/db/migrate.ts).

CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid()

-- ─────────────────────────────────────────────
-- Accounts and permissions
-- ─────────────────────────────────────────────
CREATE TYPE user_role AS ENUM ('admin', 'operator', 'viewer');

CREATE TABLE users (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email           text NOT NULL UNIQUE,
    display_name    text NOT NULL,
    password_hash   text NOT NULL,             -- argon2id
    role            user_role NOT NULL DEFAULT 'viewer',
    is_active       boolean NOT NULL DEFAULT true,
    created_at      timestamptz NOT NULL DEFAULT now(),
    last_login_at   timestamptz
);

-- ─────────────────────────────────────────────
-- Sites and robots
-- ─────────────────────────────────────────────
CREATE TABLE sites (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name            text NOT NULL,
    width_m         real NOT NULL,             -- floor plan width (meters)
    height_m        real NOT NULL,
    floorplan_url   text,                      -- floor plan image
    created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE robots (
    id              text PRIMARY KEY,          -- = MQTT clientId, e.g. dog-001
    site_id         uuid REFERENCES sites(id),
    name            text NOT NULL,
    model           text,
    firmware        text,
    group_name      text,                      -- simple grouping, e.g. "Building A Patrol"
    -- Snapshot of the latest state (live data is in Redis; this is the persisted copy for queries and restore after restart)
    online          boolean NOT NULL DEFAULT false,
    last_seen_at    timestamptz,
    last_state      text,
    last_battery    real,
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT robots_id_format CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,62}$')
);

-- Online/offline history (status topic), for availability and "when did it drop off"
CREATE TABLE robot_connectivity (
    robot_id        text NOT NULL REFERENCES robots(id) ON DELETE CASCADE,
    ts              timestamptz NOT NULL,      -- time the backend received it (the Last Will payload time cannot be trusted)
    online          boolean NOT NULL,
    reason          text NOT NULL CHECK (reason IN ('connected', 'graceful', 'lwt')),
    PRIMARY KEY (robot_id, ts)
);

-- ─────────────────────────────────────────────
-- Telemetry (high-rate time series)
-- 1000 robots x 1 row per second = 86.4 million rows per day
-- ─────────────────────────────────────────────
CREATE TABLE telemetry (
    ts              timestamptz NOT NULL,      -- robot-side time
    robot_id        text NOT NULL,             -- no FK on purpose: skips a foreign key check per row under high write rates
    seq             bigint NOT NULL,
    x               real NOT NULL,
    y               real NOT NULL,
    heading         real NOT NULL,
    battery         real NOT NULL,
    speed           real NOT NULL,
    state           text NOT NULL,
    mission_id      text,
    received_at     timestamptz NOT NULL DEFAULT now()  -- minus ts gives end-to-end latency
);

SELECT create_hypertable('telemetry', by_range('ts', INTERVAL '1 hour'));
CREATE INDEX telemetry_robot_ts_idx ON telemetry (robot_id, ts DESC);

-- Compression: segment by robot_id, order by time for the best ratio; compress after 7 days, drop after 90 days
ALTER TABLE telemetry SET (
    timescaledb.compress,
    timescaledb.compress_segmentby = 'robot_id',
    timescaledb.compress_orderby = 'ts DESC'
);
SELECT add_compression_policy('telemetry', INTERVAL '7 days');
SELECT add_retention_policy('telemetry', INTERVAL '90 days');

-- Per-minute aggregate: history charts read this instead of scanning raw data
CREATE MATERIALIZED VIEW telemetry_1m
WITH (timescaledb.continuous) AS
SELECT
    time_bucket(INTERVAL '1 minute', ts) AS bucket,
    robot_id,
    avg(battery)                AS battery_avg,
    min(battery)                AS battery_min,
    avg(speed)                  AS speed_avg,
    max(speed)                  AS speed_max,
    count(*)                    AS samples,
    -- estimate expected rows from the seq span; samples / expected is the delivery rate
    max(seq) - min(seq) + 1     AS expected_samples
FROM telemetry
GROUP BY bucket, robot_id
WITH NO DATA;

SELECT add_continuous_aggregate_policy('telemetry_1m',
    start_offset      => INTERVAL '3 hours',
    end_offset        => INTERVAL '1 minute',
    schedule_interval => INTERVAL '1 minute');
SELECT add_retention_policy('telemetry_1m', INTERVAL '2 years');

-- ─────────────────────────────────────────────
-- Events (low rate but important)
-- ─────────────────────────────────────────────
CREATE TABLE robot_events (
    event_id        uuid NOT NULL,             -- generated by the robot; used to dedup QoS 1 redeliveries
    robot_id        text NOT NULL REFERENCES robots(id) ON DELETE CASCADE,
    ts              timestamptz NOT NULL,
    type            text NOT NULL,
    severity        text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
    data            jsonb NOT NULL DEFAULT '{}',
    received_at     timestamptz NOT NULL DEFAULT now(),
    acknowledged_by uuid REFERENCES users(id), -- who acknowledged the alert
    acknowledged_at timestamptz,
    PRIMARY KEY (event_id)
);
CREATE INDEX robot_events_robot_ts_idx ON robot_events (robot_id, ts DESC);
CREATE INDEX robot_events_unacked_idx ON robot_events (ts DESC)
    WHERE severity <> 'info' AND acknowledged_at IS NULL;

-- ─────────────────────────────────────────────
-- Commands (state machine, see docs/protocol.md)
-- ─────────────────────────────────────────────
CREATE TYPE command_status AS ENUM (
    'queued', 'sent', 'received', 'completed', 'failed', 'rejected', 'timed_out'
);

CREATE TABLE commands (
    id              uuid PRIMARY KEY,          -- = commandId, unchanged on resend
    robot_id        text NOT NULL REFERENCES robots(id) ON DELETE CASCADE,
    type            text NOT NULL,
    params          jsonb NOT NULL DEFAULT '{}',
    priority        text NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'emergency')),
    status          command_status NOT NULL DEFAULT 'queued',
    reject_reason   text,
    attempts        int NOT NULL DEFAULT 0,
    issued_by       uuid REFERENCES users(id),
    issued_at       timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz NOT NULL,
    last_sent_at    timestamptz,
    received_at     timestamptz,               -- first received ack
    finished_at     timestamptz,               -- time it reached a final state
    CONSTRAINT commands_terminal_has_finish CHECK (
        (status IN ('completed', 'failed', 'rejected', 'timed_out')) = (finished_at IS NOT NULL)
    )
);
CREATE INDEX commands_robot_issued_idx ON commands (robot_id, issued_at DESC);
-- The resend scheduler only scans unfinished commands
CREATE INDEX commands_inflight_idx ON commands (last_sent_at)
    WHERE status IN ('queued', 'sent', 'received');

-- ─────────────────────────────────────────────
-- Config (desired / reported)
-- ─────────────────────────────────────────────
CREATE TABLE robot_config (
    robot_id            text PRIMARY KEY REFERENCES robots(id) ON DELETE CASCADE,
    desired_version     int NOT NULL DEFAULT 0,
    desired             jsonb NOT NULL DEFAULT '{}',
    desired_updated_by  uuid REFERENCES users(id),
    desired_updated_at  timestamptz,
    reported_version    int NOT NULL DEFAULT 0,
    reported            jsonb NOT NULL DEFAULT '{}',
    reported_rejected   text[] NOT NULL DEFAULT '{}',
    reported_at         timestamptz
);
-- in_sync = desired_version = reported_version, computed at query time

-- ─────────────────────────────────────────────
-- Patrol missions
-- ─────────────────────────────────────────────
CREATE TABLE missions (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    site_id         uuid REFERENCES sites(id),
    name            text NOT NULL,
    waypoints       jsonb NOT NULL,            -- [{x, y}, ...], same format as the start_mission command
    loop            boolean NOT NULL DEFAULT false,
    created_by      uuid REFERENCES users(id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT missions_waypoints_array CHECK (jsonb_typeof(waypoints) = 'array' AND jsonb_array_length(waypoints) > 0)
);

-- One run of a mission assigned to a robot
CREATE TABLE mission_runs (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    mission_id      uuid NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
    robot_id        text NOT NULL REFERENCES robots(id) ON DELETE CASCADE,
    command_id      uuid REFERENCES commands(id),
    status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'running', 'completed', 'aborted', 'failed')),
    started_at      timestamptz,
    finished_at     timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mission_runs_robot_idx ON mission_runs (robot_id, created_at DESC);

-- ─────────────────────────────────────────────
-- Audit log (who did what to which robot, and when)
-- ─────────────────────────────────────────────
CREATE TABLE audit_log (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    ts              timestamptz NOT NULL DEFAULT now(),
    user_id         uuid REFERENCES users(id),
    action          text NOT NULL,             -- e.g. command.issue, config.update, user.role_change
    target_type     text NOT NULL,             -- robot, mission, user
    target_id       text NOT NULL,
    detail          jsonb NOT NULL DEFAULT '{}',
    ip              inet
);
CREATE INDEX audit_log_ts_idx ON audit_log (ts DESC);
CREATE INDEX audit_log_target_idx ON audit_log (target_type, target_id, ts DESC);

-- The audit log is append-only: no updates or deletes (guards against app mistakes; in production the DB role is also limited to INSERT)
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit_log is append-only';
END;
$$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
