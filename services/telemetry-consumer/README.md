# Telemetry Consumer Service (`services/telemetry-consumer`)

Concurrent Go microservice that consumes StudyHub & TestHub telemetry events from Apache Kafka, normalizes `snake_case` and `camelCase` schemas from `@repo/telemetry`, and writes gzipped JSONL batches to **Amazon S3** (or bulk-copies to PostgreSQL).

## Features
- **Concurrent Worker Pool**: Bounded channel + configurable worker goroutines (`WORKER_COUNT`).
- **Time & Size Batching**: Flushes batches on `BATCH_SIZE` (default `2000`) or `FLUSH_INTERVAL` (default `30s`) to minimize S3 `PUT` costs and maximize gzip compression.
- **At-Least-Once Delivery**: Manual Kafka offset commits only after successful storage flush; malformed events route to `KAFKA_DLQ_TOPIC`.
- **Hive-Style S3 Partitioning**: `telemetry/source=<topic>/dt=YYYY-MM-DD/hr=HH/<uuid>.jsonl.gz` for on-demand SQL queries in AWS Athena or DuckDB.
- **Observability**: `GET /healthz` and `GET /metrics` on `:8080`.

## Running Locally
```bash
# 1. Start Kafka
docker compose up -d zookeeper kafka

# 2. Configure env (S3 or Postgres fallback)
export TELEMETRY_DB_DRIVER=s3
export AWS_REGION=ap-south-1
export S3_TELEMETRY_BUCKET=your-telemetry-bucket
export KAFKA_BROKERS=localhost:9092

# 3. Run
go run ./cmd/consumer
```
