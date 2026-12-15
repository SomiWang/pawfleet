-- 第 3 步：指令派送與參數下發

-- 參數 desired 最後一次發布到 MQTT 的時間；desired 比 reported 新且太久沒發布時，派送器會再發一次
ALTER TABLE robot_config ADD COLUMN IF NOT EXISTS desired_sent_at timestamptz;

-- 派送器每 250 ms 找「該送或該重送」的指令；這個索引讓掃描只碰未結束的指令
DROP INDEX IF EXISTS commands_inflight_idx;
CREATE INDEX commands_inflight_idx ON commands (issued_at)
    WHERE status IN ('queued', 'sent', 'received');

-- 收到重複 ack（機器人去重後重發結果）的次數，用來觀察重送是否太積極
ALTER TABLE commands ADD COLUMN IF NOT EXISTS duplicate_acks int NOT NULL DEFAULT 0;

-- broker 本身當掉時不會送出 Last Will；後端發現機器狗太久沒消息會自己判定離線（reason = timeout）
ALTER TABLE robot_connectivity DROP CONSTRAINT IF EXISTS robot_connectivity_reason_check;
ALTER TABLE robot_connectivity ADD CONSTRAINT robot_connectivity_reason_check
    CHECK (reason IN ('connected', 'graceful', 'lwt', 'timeout'));
