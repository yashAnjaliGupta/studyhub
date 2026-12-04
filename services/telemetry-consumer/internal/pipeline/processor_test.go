package pipeline

import (
	"context"
	"log/slog"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/studyhub/telemetry-consumer/internal/model"
	"github.com/studyhub/telemetry-consumer/internal/storage"
	"github.com/twmb/franz-go/pkg/kgo"
)

type fakeConsumer struct {
	mu        sync.Mutex
	fetches   []kgo.Fetches
	committed []*kgo.Record
	dlq       []*kgo.Record
}

func (f *fakeConsumer) PollFetches(ctx context.Context) kgo.Fetches {
	f.mu.Lock()
	if len(f.fetches) > 0 {
		next := f.fetches[0]
		f.fetches = f.fetches[1:]
		f.mu.Unlock()
		return next
	}
	f.mu.Unlock()

	<-ctx.Done()
	return nil
}

func (f *fakeConsumer) CommitRecords(_ context.Context, records ...*kgo.Record) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.committed = append(f.committed, records...)
	return nil
}

func (f *fakeConsumer) PublishDLQ(_ context.Context, rec *kgo.Record, _ string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dlq = append(f.dlq, rec)
	return nil
}

type fakeStorage struct {
	mu      sync.Mutex
	batches [][]model.TelemetryEvent
}

func (s *fakeStorage) InsertBatch(_ context.Context, events []model.TelemetryEvent) (storage.BatchResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make([]model.TelemetryEvent, len(events))
	copy(cp, events)
	s.batches = append(s.batches, cp)
	return storage.BatchResult{EventsWritten: int64(len(events)), BytesWritten: 128}, nil
}

func (s *fakeStorage) Ping(context.Context) error { return nil }
func (s *fakeStorage) Close() error               { return nil }

func TestProcessor_ProcessesValidAndDLQRecords(t *testing.T) {
	valid1 := &kgo.Record{
		Topic: "studyhub-telemetry",
		Value: []byte(`{"event_id":"e1","timestamp":1733290000000,"event_type":"page_viewed"}`),
	}
	valid2 := &kgo.Record{
		Topic: "exam-telemetry",
		Value: []byte(`{"event_id":"e2","timestamp":1733290001000,"eventType":"answer_selected"}`),
	}
	invalid := &kgo.Record{
		Topic: "exam-telemetry",
		Value: []byte(`not-json`),
	}

	fc := &fakeConsumer{
		fetches: []kgo.Fetches{
			{
				{
					Topics: []kgo.FetchTopic{
						{
							Topic: "mixed",
							Partitions: []kgo.FetchPartition{
								{Records: []*kgo.Record{valid1, invalid, valid2}},
							},
						},
					},
				},
			},
		},
	}
	fs := &fakeStorage{}
	logger := slog.New(slog.NewTextHandler(os.Stdout, nil))

	proc := NewProcessor(fc, fs, logger, 2, 16, 2, 50*time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()

	if err := proc.Run(ctx); err != nil {
		t.Fatalf("Processor.Run failed: %v", err)
	}

	snap := proc.Metrics().Snapshot()
	if snap.EventsConsumed != 3 {
		t.Fatalf("expected 3 consumed, got %d", snap.EventsConsumed)
	}
	if snap.EventsWritten != 2 {
		t.Fatalf("expected 2 written, got %d", snap.EventsWritten)
	}
	if snap.DLQCount != 1 {
		t.Fatalf("expected 1 DLQ, got %d", snap.DLQCount)
	}
	if len(fc.dlq) != 1 {
		t.Fatalf("expected 1 record in fake DLQ, got %d", len(fc.dlq))
	}
	if len(fc.committed) != 3 {
		t.Fatalf("expected 3 committed offsets (2 valid + 1 DLQ), got %d", len(fc.committed))
	}
}
