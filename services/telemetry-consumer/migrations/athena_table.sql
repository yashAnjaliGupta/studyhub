-- External AWS Athena table over S3 partitioned gzipped JSONL telemetry dumps.
-- Update LOCATION to match your S3 bucket and prefix, then run MSCK REPAIR TABLE studyhub_telemetry;

CREATE EXTERNAL TABLE IF NOT EXISTS studyhub_telemetry (
    event_id           STRING,
    event_ts           STRING,
    event_type         STRING,
    source_topic       STRING,
    user_id            STRING,
    session_id         STRING,
    attempt_id         STRING,
    paper_id           STRING,
    question_id        STRING,
    option_id          STRING,
    subject            STRING,
    topic              STRING,
    page_url           STRING,
    time_spent_seconds DOUBLE,
    payload            STRING
)
PARTITIONED BY (source STRING, dt STRING, hr STRING)
ROW FORMAT SERDE 'org.openx.data.jsonserde.JsonSerDe'
WITH SERDEPROPERTIES (
    'ignore.malformed.json' = 'true'
)
LOCATION 's3://studyhub-telemetry-logs/telemetry/'
TBLPROPERTIES ('has_encrypted_data'='false');
