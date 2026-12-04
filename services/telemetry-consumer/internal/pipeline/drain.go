package pipeline

import (
	"context"
	"time"

	"github.com/studyhub/telemetry-consumer/internal/model"
	"github.com/twmb/franz-go/pkg/kgo"
)

// DrainOnce polls Kafka until ctx expires or no new records arrive for idleTimeout,
// normalizes and persists all collected events in batches, commits offsets, and returns metrics.
func (p *Processor) DrainOnce(ctx context.Context, idleTimeout time.Duration) (MetricsSnapshot, error) {
	if idleTimeout <= 0 {
		idleTimeout = 3 * time.Second
	}

	var (
		events  []model.TelemetryEvent
		records []*kgo.Record
	)

	flush := func() error {
		if len(events) == 0 {
			return nil
		}
		flushCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		res, err := p.store.InsertBatch(flushCtx, events)
		if err != nil {
			p.metrics.StorageErrors.Add(1)
			return err
		}
		if err := p.consumer.CommitRecords(flushCtx, records...); err != nil {
			p.logger.Error("failed to commit kafka offsets after drain flush", "err", err)
		}
		p.metrics.EventsWritten.Add(res.EventsWritten)
		p.metrics.BytesWritten.Add(res.BytesWritten)
		p.metrics.BatchesFlushed.Add(1)

		events = events[:0]
		records = records[:0]
		return nil
	}

	for {
		if ctx.Err() != nil {
			break
		}

		pollCtx, cancel := context.WithTimeout(ctx, idleTimeout)
		fetches := p.consumer.PollFetches(pollCtx)
		cancel()

		if errs := fetches.Errors(); len(errs) > 0 {
			for _, fe := range errs {
				if fe.Err == context.DeadlineExceeded || fe.Err == context.Canceled {
					continue
				}
				p.logger.Warn("kafka fetch error during drain",
					"topic", fe.Topic,
					"partition", fe.Partition,
					"err", fe.Err,
				)
			}
		}

		count := 0
		fetches.EachRecord(func(rec *kgo.Record) {
			count++
			p.metrics.EventsConsumed.Add(1)

			ev, err := model.Normalize(rec.Value, rec.Topic)
			if err != nil {
				p.metrics.DLQCount.Add(1)
				dlqCtx, dlqCancel := context.WithTimeout(context.Background(), 5*time.Second)
				if dlqErr := p.consumer.PublishDLQ(dlqCtx, rec, err.Error()); dlqErr != nil {
					p.logger.Error("failed to publish to DLQ", "err", dlqErr)
				} else if commitErr := p.consumer.CommitRecords(dlqCtx, rec); commitErr != nil {
					p.logger.Error("failed to commit DLQ record offset", "err", commitErr)
				}
				dlqCancel()
				return
			}

			events = append(events, ev)
			records = append(records, rec)
		})

		if len(events) >= p.batchSize {
			if err := flush(); err != nil {
				return p.metrics.Snapshot(), err
			}
		}

		if count == 0 {
			break
		}
	}

	if err := flush(); err != nil {
		return p.metrics.Snapshot(), err
	}

	return p.metrics.Snapshot(), nil
}
