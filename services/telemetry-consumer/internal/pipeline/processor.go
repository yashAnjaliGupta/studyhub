package pipeline

import (
	"context"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/studyhub/telemetry-consumer/internal/model"
	"github.com/studyhub/telemetry-consumer/internal/storage"
	"github.com/twmb/franz-go/pkg/kgo"
)

// RecordConsumer abstracts Kafka polling, committing, and DLQ publishing.
type RecordConsumer interface {
	PollFetches(ctx context.Context) kgo.Fetches
	CommitRecords(ctx context.Context, records ...*kgo.Record) error
	PublishDLQ(ctx context.Context, rec *kgo.Record, reason string) error
}

// Metrics tracks runtime counters using lock-free atomics.
type Metrics struct {
	EventsConsumed atomic.Int64
	EventsWritten  atomic.Int64
	BytesWritten   atomic.Int64
	BatchesFlushed atomic.Int64
	DLQCount       atomic.Int64
	StorageErrors  atomic.Int64
}

// MetricsSnapshot is a JSON-serializable snapshot of Metrics.
type MetricsSnapshot struct {
	EventsConsumed int64 `json:"events_consumed"`
	EventsWritten  int64 `json:"events_written"`
	BytesWritten   int64 `json:"bytes_written"`
	BatchesFlushed int64 `json:"batches_flushed"`
	DLQCount       int64 `json:"dlq_count"`
	StorageErrors  int64 `json:"storage_errors"`
}

// Snapshot returns a point-in-time copy of all metrics.
func (m *Metrics) Snapshot() MetricsSnapshot {
	return MetricsSnapshot{
		EventsConsumed: m.EventsConsumed.Load(),
		EventsWritten:  m.EventsWritten.Load(),
		BytesWritten:   m.BytesWritten.Load(),
		BatchesFlushed: m.BatchesFlushed.Load(),
		DLQCount:       m.DLQCount.Load(),
		StorageErrors:  m.StorageErrors.Load(),
	}
}

type parsedItem struct {
	event  model.TelemetryEvent
	record *kgo.Record
}

// Processor orchestrates concurrent Kafka consumption, normalization, and batched storage writes.
type Processor struct {
	consumer      RecordConsumer
	store         storage.Storage
	logger        *slog.Logger
	workerCount   int
	channelBuffer int
	batchSize     int
	flushInterval time.Duration
	metrics       Metrics
}

// NewProcessor constructs a telemetry processing pipeline.
func NewProcessor(
	consumer RecordConsumer,
	store storage.Storage,
	logger *slog.Logger,
	workerCount int,
	channelBuffer int,
	batchSize int,
	flushInterval time.Duration,
) *Processor {
	if workerCount <= 0 {
		workerCount = 8
	}
	if channelBuffer <= 0 {
		channelBuffer = 4096
	}
	if batchSize <= 0 {
		batchSize = 2000
	}
	if flushInterval <= 0 {
		flushInterval = 30 * time.Second
	}
	return &Processor{
		consumer:      consumer,
		store:         store,
		logger:        logger,
		workerCount:   workerCount,
		channelBuffer: channelBuffer,
		batchSize:     batchSize,
		flushInterval: flushInterval,
	}
}

// Metrics returns the processor's live metrics.
func (p *Processor) Metrics() *Metrics {
	return &p.metrics
}

// Run starts the fetcher, worker pool, and batcher until ctx is cancelled, then drains cleanly.
func (p *Processor) Run(ctx context.Context) error {
	rawCh := make(chan *kgo.Record, p.channelBuffer)
	parsedCh := make(chan parsedItem, p.channelBuffer)

	var workersWG sync.WaitGroup
	for i := 0; i < p.workerCount; i++ {
		workersWG.Add(1)
		go func(workerID int) {
			defer workersWG.Done()
			p.runWorker(ctx, workerID, rawCh, parsedCh)
		}(i)
	}

	var batcherWG sync.WaitGroup
	batcherWG.Add(1)
	go func() {
		defer batcherWG.Done()
		p.runBatcher(parsedCh)
	}()

	// Fetch loop
	for {
		if ctx.Err() != nil {
			break
		}
		fetches := p.consumer.PollFetches(ctx)
		if errs := fetches.Errors(); len(errs) > 0 {
			for _, fe := range errs {
				if ctx.Err() != nil {
					break
				}
				p.logger.Warn("kafka fetch error",
					"topic", fe.Topic,
					"partition", fe.Partition,
					"err", fe.Err,
				)
			}
		}

		fetches.EachRecord(func(rec *kgo.Record) {
			p.metrics.EventsConsumed.Add(1)
			select {
			case rawCh <- rec:
			case <-ctx.Done():
			}
		})
	}

	// Graceful drain: close rawCh -> wait for workers -> close parsedCh -> wait for batcher
	close(rawCh)
	workersWG.Wait()
	close(parsedCh)
	batcherWG.Wait()

	return nil
}

func (p *Processor) runWorker(ctx context.Context, _ int, rawCh <-chan *kgo.Record, parsedCh chan<- parsedItem) {
	for rec := range rawCh {
		ev, err := model.Normalize(rec.Value, rec.Topic)
		if err != nil {
			p.metrics.DLQCount.Add(1)
			p.logger.Warn("malformed telemetry event; routing to DLQ",
				"topic", rec.Topic,
				"partition", rec.Partition,
				"offset", rec.Offset,
				"err", err,
			)
			dlqCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			if dlqErr := p.consumer.PublishDLQ(dlqCtx, rec, err.Error()); dlqErr != nil {
				p.logger.Error("failed to publish to DLQ", "err", dlqErr)
			} else if commitErr := p.consumer.CommitRecords(dlqCtx, rec); commitErr != nil {
				p.logger.Error("failed to commit DLQ record offset", "err", commitErr)
			}
			cancel()
			continue
		}

		select {
		case parsedCh <- parsedItem{event: ev, record: rec}:
		case <-ctx.Done():
			// Still push during shutdown drain so in-flight parsed events aren't dropped
			parsedCh <- parsedItem{event: ev, record: rec}
		}
	}
}

func (p *Processor) runBatcher(parsedCh <-chan parsedItem) {
	ticker := time.NewTicker(p.flushInterval)
	defer ticker.Stop()

	batch := make([]parsedItem, 0, p.batchSize)

	flush := func() {
		if len(batch) == 0 {
			return
		}
		events := make([]model.TelemetryEvent, len(batch))
		records := make([]*kgo.Record, len(batch))
		for i, item := range batch {
			events[i] = item.event
			records[i] = item.record
		}

		flushCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		res, err := p.store.InsertBatch(flushCtx, events)
		if err != nil {
			p.metrics.StorageErrors.Add(1)
			p.logger.Error("failed to persist telemetry batch; offsets not committed",
				"batch_size", len(events),
				"err", err,
			)
			cancel()
			batch = batch[:0]
			return
		}

		if err := p.consumer.CommitRecords(flushCtx, records...); err != nil {
			p.logger.Error("failed to commit kafka offsets after batch insert",
				"batch_size", len(records),
				"err", err,
			)
		}
		cancel()

		p.metrics.EventsWritten.Add(res.EventsWritten)
		p.metrics.BytesWritten.Add(res.BytesWritten)
		p.metrics.BatchesFlushed.Add(1)
		p.logger.Info("flushed telemetry batch",
			"events", res.EventsWritten,
			"bytes", res.BytesWritten,
		)

		batch = batch[:0]
	}

	for {
		select {
		case item, ok := <-parsedCh:
			if !ok {
				flush()
				return
			}
			batch = append(batch, item)
			if len(batch) >= p.batchSize {
				flush()
			}
		case <-ticker.C:
			flush()
		}
	}
}
