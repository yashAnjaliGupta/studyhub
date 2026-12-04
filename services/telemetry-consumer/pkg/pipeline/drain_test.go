package pipeline

import (
	"context"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
)

func TestProcessor_DrainOnce(t *testing.T) {
	valid1 := &kgo.Record{
		Topic: "studyhub-telemetry",
		Value: []byte(`{"event_id":"d1","timestamp":1733290000000,"event_type":"page_viewed"}`),
	}
	valid2 := &kgo.Record{
		Topic: "testhub-telemetry",
		Value: []byte(`{"event_id":"d2","timestamp":1733290001000,"eventType":"answer_selected"}`),
	}
	invalid := &kgo.Record{
		Topic: "exam-telemetry",
		Value: []byte(`{bad`),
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

	proc := NewProcessor(fc, fs, logger, 2, 16, 100, time.Second)

	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()

	snap, err := proc.DrainOnce(ctx, 50*time.Millisecond)
	if err != nil {
		t.Fatalf("DrainOnce failed: %v", err)
	}
	if snap.EventsConsumed != 3 || snap.EventsWritten != 2 || snap.DLQCount != 1 {
		t.Fatalf("unexpected drain metrics: %+v", snap)
	}
	if len(fc.committed) != 3 {
		t.Fatalf("expected 3 committed offsets, got %d", len(fc.committed))
	}
}
