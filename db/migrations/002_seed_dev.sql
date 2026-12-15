-- Development seed data: one site and 10 robot dogs (matches the simulator default ROBOT_COUNT=10)
-- User accounts are created by the backend seed command (argon2 hashes are needed), not in SQL.

INSERT INTO sites (id, name, width_m, height_m)
VALUES ('00000000-0000-0000-0000-000000000001', 'Zhubei Demo Plant', 120, 80);

INSERT INTO robots (id, site_id, name, model, group_name)
SELECT format('dog-%s', lpad(i::text, 3, '0')),
       '00000000-0000-0000-0000-000000000001',
       format('Patrol Dog %s', i),
       'SimDog Q1',
       CASE WHEN i <= 5 THEN 'Building A Patrol' ELSE 'Building B Patrol' END
FROM generate_series(1, 10) AS i;

INSERT INTO robot_config (robot_id)
SELECT id FROM robots;
