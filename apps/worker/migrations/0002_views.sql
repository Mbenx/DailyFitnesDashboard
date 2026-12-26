CREATE VIEW daily_steps AS
SELECT date(ts) AS day, SUM(steps) AS steps
FROM steps GROUP BY date(ts);

CREATE VIEW daily_heart_rate AS
SELECT date(ts) AS day,
       CAST(ROUND(AVG(bpm)) AS INTEGER) AS hr_avg,
       MIN(bpm) AS hr_min, MAX(bpm) AS hr_max, COUNT(*) AS samples
FROM heart_rate GROUP BY date(ts);

-- Resting heart rate: mean of the 30 lowest samples between 00:00 and 07:00.
CREATE VIEW daily_resting_hr AS
SELECT day, CAST(ROUND(AVG(bpm)) AS INTEGER) AS resting_hr FROM (
  SELECT date(ts) AS day, bpm,
         ROW_NUMBER() OVER (PARTITION BY date(ts) ORDER BY bpm) AS rn
  FROM heart_rate WHERE time(ts) < '07:00:00'
) WHERE rn <= 30 GROUP BY day;

CREATE VIEW daily_sleep AS
SELECT sleep_date AS day,
       SUM(CASE WHEN is_nap = 0 THEN asleep_s ELSE 0 END) / 60 AS night_sleep_min,
       SUM(CASE WHEN is_nap = 1 THEN asleep_s ELSE 0 END) / 60 AS nap_min,
       SUM(CASE WHEN is_nap = 0 THEN deep_s  ELSE 0 END) / 60 AS deep_min,
       SUM(CASE WHEN is_nap = 0 THEN rem_s   ELSE 0 END) / 60 AS rem_min,
       SUM(CASE WHEN is_nap = 0 THEN light_s ELSE 0 END) / 60 AS light_min,
       SUM(CASE WHEN is_nap = 0 THEN awake_s ELSE 0 END) / 60 AS awake_min
FROM sleep_sessions GROUP BY sleep_date;

CREATE VIEW daily_activity AS
SELECT date(start_ts) AS day, COUNT(*) AS activities,
       SUM(kcal) AS activity_kcal, SUM(active_s) / 60 AS active_min
FROM activities GROUP BY date(start_ts);

CREATE VIEW daily_body AS
SELECT date(ts) AS day, weight_kg, body_fat_pct, bmi
FROM body_composition b
WHERE ts = (SELECT MAX(ts) FROM body_composition b2 WHERE date(b2.ts) = date(b.ts));

CREATE VIEW daily_summary AS
WITH days AS (
  SELECT day FROM daily_steps UNION SELECT day FROM daily_heart_rate
  UNION SELECT day FROM daily_sleep UNION SELECT day FROM daily_activity
  UNION SELECT day FROM daily_body
)
SELECT d.day, s.steps, h.hr_avg, h.hr_min, h.hr_max, r.resting_hr,
       sl.night_sleep_min, sl.deep_min, sl.rem_min, sl.nap_min,
       a.activities, a.activity_kcal, a.active_min,
       b.weight_kg, b.body_fat_pct
FROM days d
LEFT JOIN daily_steps s USING (day)
LEFT JOIN daily_heart_rate h USING (day)
LEFT JOIN daily_resting_hr r USING (day)
LEFT JOIN daily_sleep sl USING (day)
LEFT JOIN daily_activity a USING (day)
LEFT JOIN daily_body b USING (day);
