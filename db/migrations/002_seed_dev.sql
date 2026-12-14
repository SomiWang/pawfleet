-- 開發用種子資料：一個廠區、10 台機器狗（與模擬器預設 ROBOT_COUNT=10 對應）
-- 使用者帳號由後端的 seed 指令建立（需要 argon2 雜湊），不放在 SQL。

INSERT INTO sites (id, name, width_m, height_m)
VALUES ('00000000-0000-0000-0000-000000000001', '竹北示範廠區', 120, 80);

INSERT INTO robots (id, site_id, name, model, group_name)
SELECT format('dog-%s', lpad(i::text, 3, '0')),
       '00000000-0000-0000-0000-000000000001',
       format('巡檢犬 %s 號', i),
       'SimDog Q1',
       CASE WHEN i <= 5 THEN 'A 棟巡檢隊' ELSE 'B 棟巡檢隊' END
FROM generate_series(1, 10) AS i;

INSERT INTO robot_config (robot_id)
SELECT id FROM robots;
