package storage

import (
	"context"

	"github.com/studyhub/telemetry-consumer/internal/model"
)

// BatchResult reports metrics from a single storage flush.
type BatchResult struct {
	EventsWritten int64
	BytesWritten  int64
}

// Storage persists normalized telemetry event batches.
type Storage interface {
	InsertBatch(ctx context.Context, events []model.TelemetryEvent) (BatchResult, error)
	Ping(ctx context.Context) error
	Close() error
}
