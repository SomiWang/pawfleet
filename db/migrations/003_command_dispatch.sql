-- Step 3: command dispatch and config delivery

-- When the desired config was last published to MQTT; if desired is newer than reported and not republished for too long, the dispatcher publishes it again
ALTER TABLE robot_config ADD COLUMN IF NOT EXISTS desired_sent_at timestamptz;

-- Every 250 ms the dispatcher looks for commands due to send or resend; this index keeps the scan on unfinished commands
DROP INDEX IF EXISTS commands_inflight_idx;
CREATE INDEX commands_inflight_idx ON commands (issued_at)
    WHERE status IN ('queued', 'sent', 'received');

-- Count of duplicate acks (the robot dedups and resends its result), to see whether resending is too aggressive
ALTER TABLE commands ADD COLUMN IF NOT EXISTS duplicate_acks int NOT NULL DEFAULT 0;

-- When the broker itself crashes no Last Will is sent; the backend marks a robot offline after too long without messages (reason = timeout)
ALTER TABLE robot_connectivity DROP CONSTRAINT IF EXISTS robot_connectivity_reason_check;
ALTER TABLE robot_connectivity ADD CONSTRAINT robot_connectivity_reason_check
    CHECK (reason IN ('connected', 'graceful', 'lwt', 'timeout'));
