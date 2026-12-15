-- migrate:no-transaction（連續聚合不能在 transaction 內建立）
-- PawFleet 資料庫初始 schema（PostgreSQL 16 + TimescaleDB），由後端啟動時的 migration 執行（backend/src/db/migrate.ts）。

CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid()

-- ─────────────────────────────────────────────
-- 帳號與權限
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
-- 場域與機器人
-- ─────────────────────────────────────────────
CREATE TABLE sites (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name            text NOT NULL,
    width_m         real NOT NULL,             -- 平面圖寬（公尺）
    height_m        real NOT NULL,
    floorplan_url   text,                      -- 平面圖圖片
    created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE robots (
    id              text PRIMARY KEY,          -- = MQTT clientId，例如 dog-001
    site_id         uuid REFERENCES sites(id),
    name            text NOT NULL,
    model           text,
    firmware        text,
    group_name      text,                      -- 簡單分組，例如「A 棟巡檢隊」
    -- 最新狀態的快照（即時資料在 Redis，這裡是落地的備份，方便查詢與重啟後還原）
    online          boolean NOT NULL DEFAULT false,
    last_seen_at    timestamptz,
    last_state      text,
    last_battery    real,
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT robots_id_format CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,62}$')
);

-- 上線／離線歷史（status topic），用來算妥善率與查「什麼時候失聯」
CREATE TABLE robot_connectivity (
    robot_id        text NOT NULL REFERENCES robots(id) ON DELETE CASCADE,
    ts              timestamptz NOT NULL,      -- 後端收到的時間（Last Will 的 payload 時間不可信）
    online          boolean NOT NULL,
    reason          text NOT NULL CHECK (reason IN ('connected', 'graceful', 'lwt')),
    PRIMARY KEY (robot_id, ts)
);

-- ─────────────────────────────────────────────
-- 遙測（高頻時序資料）
-- 1000 台 × 每秒 1 筆 = 一天 8,640 萬筆
-- ─────────────────────────────────────────────
CREATE TABLE telemetry (
    ts              timestamptz NOT NULL,      -- 機器人端時間
    robot_id        text NOT NULL,             -- 刻意不加 FK：高頻寫入時省掉每筆的外鍵檢查
    seq             bigint NOT NULL,
    x               real NOT NULL,
    y               real NOT NULL,
    heading         real NOT NULL,
    battery         real NOT NULL,
    speed           real NOT NULL,
    state           text NOT NULL,
    mission_id      text,
    received_at     timestamptz NOT NULL DEFAULT now()  -- 與 ts 相減可得端到端延遲
);

SELECT create_hypertable('telemetry', by_range('ts', INTERVAL '1 hour'));
CREATE INDEX telemetry_robot_ts_idx ON telemetry (robot_id, ts DESC);

-- 壓縮：依 robot_id 分段、時間排序，壓縮率最好；7 天後壓縮，90 天後刪除
ALTER TABLE telemetry SET (
    timescaledb.compress,
    timescaledb.compress_segmentby = 'robot_id',
    timescaledb.compress_orderby = 'ts DESC'
);
SELECT add_compression_policy('telemetry', INTERVAL '7 days');
SELECT add_retention_policy('telemetry', INTERVAL '90 days');

-- 每分鐘聚合：歷史圖表讀這個，不掃原始資料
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
    -- 用 seq 的跨度估算應收筆數，samples / expected 就是收包率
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
-- 事件（低頻但重要）
-- ─────────────────────────────────────────────
CREATE TABLE robot_events (
    event_id        uuid NOT NULL,             -- 機器人產生；QoS 1 重複送達時靠它去重
    robot_id        text NOT NULL REFERENCES robots(id) ON DELETE CASCADE,
    ts              timestamptz NOT NULL,
    type            text NOT NULL,
    severity        text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
    data            jsonb NOT NULL DEFAULT '{}',
    received_at     timestamptz NOT NULL DEFAULT now(),
    acknowledged_by uuid REFERENCES users(id), -- 告警被誰確認
    acknowledged_at timestamptz,
    PRIMARY KEY (event_id)
);
CREATE INDEX robot_events_robot_ts_idx ON robot_events (robot_id, ts DESC);
CREATE INDEX robot_events_unacked_idx ON robot_events (ts DESC)
    WHERE severity <> 'info' AND acknowledged_at IS NULL;

-- ─────────────────────────────────────────────
-- 指令（狀態機，見 docs/protocol.md）
-- ─────────────────────────────────────────────
CREATE TYPE command_status AS ENUM (
    'queued', 'sent', 'received', 'completed', 'failed', 'rejected', 'timed_out'
);

CREATE TABLE commands (
    id              uuid PRIMARY KEY,          -- = commandId，重送時不變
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
    received_at     timestamptz,               -- 第一次收到 received ack
    finished_at     timestamptz,               -- 進入終態的時間
    CONSTRAINT commands_terminal_has_finish CHECK (
        (status IN ('completed', 'failed', 'rejected', 'timed_out')) = (finished_at IS NOT NULL)
    )
);
CREATE INDEX commands_robot_issued_idx ON commands (robot_id, issued_at DESC);
-- 重送排程器只掃還沒結束的指令
CREATE INDEX commands_inflight_idx ON commands (last_sent_at)
    WHERE status IN ('queued', 'sent', 'received');

-- ─────────────────────────────────────────────
-- 參數（desired / reported）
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
-- in_sync = desired_version = reported_version，查詢時算即可

-- ─────────────────────────────────────────────
-- 巡檢任務
-- ─────────────────────────────────────────────
CREATE TABLE missions (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    site_id         uuid REFERENCES sites(id),
    name            text NOT NULL,
    waypoints       jsonb NOT NULL,            -- [{x, y}, ...]，與 cmd start_mission 的格式一致
    loop            boolean NOT NULL DEFAULT false,
    created_by      uuid REFERENCES users(id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT missions_waypoints_array CHECK (jsonb_typeof(waypoints) = 'array' AND jsonb_array_length(waypoints) > 0)
);

-- 任務派給某台機器人的一次執行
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
-- 操作稽核紀錄（誰在什麼時候對哪台做了什麼）
-- ─────────────────────────────────────────────
CREATE TABLE audit_log (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    ts              timestamptz NOT NULL DEFAULT now(),
    user_id         uuid REFERENCES users(id),
    action          text NOT NULL,             -- 例如 command.issue、config.update、user.role_change
    target_type     text NOT NULL,             -- robot、mission、user
    target_id       text NOT NULL,
    detail          jsonb NOT NULL DEFAULT '{}',
    ip              inet
);
CREATE INDEX audit_log_ts_idx ON audit_log (ts DESC);
CREATE INDEX audit_log_target_idx ON audit_log (target_type, target_id, ts DESC);

-- 稽核紀錄只能新增，不能改、不能刪（擋住應用程式誤刪；正式環境再以資料庫帳號權限只給 INSERT）
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit_log is append-only';
END;
$$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
