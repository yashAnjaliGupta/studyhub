package storage

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/studyhub/telemetry-consumer/internal/model"
)

const createPostgresTableSQL = `
CREATE TABLE IF NOT EXISTS telemetry_events (
    event_id           TEXT NOT NULL,
    event_ts           TIMESTAMPTZ NOT NULL,
    event_type         TEXT NOT NULL,
    source_topic       TEXT NOT NULL,
    user_id            TEXT,
    session_id         TEXT,
    attempt_id         TEXT,
    paper_id           TEXT,
    question_id        TEXT,
    option_id          TEXT,
    subject            TEXT,
    topic              TEXT,
    page_url           TEXT,
    time_spent_seconds DOUBLE PRECISION,
    payload            JSONB,
    PRIMARY KEY (event_id, event_ts)
);
CREATE INDEX IF NOT EXISTS idx_telemetry_user_ts ON telemetry_events (user_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_telemetry_attempt ON telemetry_events (attempt_id) WHERE attempt_id IS NOT NULL;
`

// PostgresStorage persists batches to PostgreSQL using pgx CopyFrom.
type PostgresStorage struct {
	pool *pgxpool.Pool
}

// NewPostgresStorage connects to PostgreSQL and ensures the target table exists.
func NewPostgresStorage(ctx context.Context, dsn string) (*PostgresStorage, error) {
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, fmt.Errorf("pgxpool new: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("postgres ping: %w", err)
	}
	if _, err := pool.Exec(ctx, createPostgresTableSQL); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ensure telemetry_events table: %w", err)
	}
	return &PostgresStorage{pool: pool}, nil
}

// InsertBatch bulk-loads events using PostgreSQL's binary COPY protocol.
func (p *PostgresStorage) InsertBatch(ctx context.Context, events []model.TelemetryEvent) (BatchResult, error) {
	if len(events) == 0 {
		return BatchResult{}, nil
	}

	rows := make([][]any, 0, len(events))
	for _, ev := range events {
		rows = append(rows, []any{
			ev.EventID,
			ev.EventTS,
			ev.EventType,
			ev.SourceTopic,
			nullIfEmpty(ev.UserID),
			nullIfEmpty(ev.SessionID),
			nullIfEmpty(ev.AttemptID),
			nullIfEmpty(ev.PaperID),
			nullIfEmpty(ev.QuestionID),
			nullIfEmpty(ev.OptionID),
			nullIfEmpty(ev.Subject),
			nullIfEmpty(ev.Topic),
			nullIfEmpty(ev.PageURL),
			ev.TimeSpentSeconds,
			ev.Payload,
		})
	}

	cols := []string{
		"event_id", "event_ts", "event_type", "source_topic",
		"user_id", "session_id", "attempt_id", "paper_id",
		"question_id", "option_id", "subject", "topic",
		"page_url", "time_spent_seconds", "payload",
	}

	n, err := p.pool.CopyFrom(ctx, pgx.Identifier{"telemetry_events"}, cols, pgx.CopyFromRows(rows))
	if err != nil {
		return BatchResult{}, fmt.Errorf("postgres copyfrom: %w", err)
	}
	return BatchResult{EventsWritten: n}, nil
}

// Ping checks PostgreSQL connectivity.
func (p *PostgresStorage) Ping(ctx context.Context) error {
	return p.pool.Ping(ctx)
}

// Close closes the underlying connection pool.
func (p *PostgresStorage) Close() error {
	p.pool.Close()
	return nil
}

func nullIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}
