package storage

import (
	"compress/gzip"
	"context"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/studyhub/telemetry-consumer/internal/model"
)

type mockS3Client struct {
	mu      sync.Mutex
	uploads map[string][]byte
}

func (m *mockS3Client) PutObject(_ context.Context, params *s3.PutObjectInput, _ ...func(*s3.Options)) (*s3.PutObjectOutput, error) {
	data, err := io.ReadAll(params.Body)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.uploads == nil {
		m.uploads = make(map[string][]byte)
	}
	m.uploads[*params.Key] = data
	return &s3.PutObjectOutput{}, nil
}

func (m *mockS3Client) HeadBucket(_ context.Context, _ *s3.HeadBucketInput, _ ...func(*s3.Options)) (*s3.HeadBucketOutput, error) {
	return &s3.HeadBucketOutput{}, nil
}

func TestS3Storage_InsertBatchPartitionsAndGzips(t *testing.T) {
	mock := &mockS3Client{}
	store := NewS3StorageWithClient(mock, "test-bucket", "telemetry")

	ts1 := time.Date(2026, 12, 4, 6, 15, 0, 0, time.UTC)
	ts2 := time.Date(2026, 12, 4, 7, 10, 0, 0, time.UTC)

	events := []model.TelemetryEvent{
		{EventID: "e1", EventTS: ts1, EventType: "page_viewed", SourceTopic: "studyhub-telemetry", Payload: "{}"},
		{EventID: "e2", EventTS: ts1, EventType: "page_viewed", SourceTopic: "studyhub-telemetry", Payload: "{}"},
		{EventID: "e3", EventTS: ts2, EventType: "answer_selected", SourceTopic: "exam-telemetry", Payload: "{}"},
	}

	res, err := store.InsertBatch(context.Background(), events)
	if err != nil {
		t.Fatalf("InsertBatch failed: %v", err)
	}
	if res.EventsWritten != 3 || res.BytesWritten <= 0 {
		t.Fatalf("unexpected batch result: %+v", res)
	}
	if len(mock.uploads) != 2 {
		t.Fatalf("expected 2 partitioned S3 objects, got %d", len(mock.uploads))
	}

	for key, compressed := range mock.uploads {
		if !strings.HasSuffix(key, ".jsonl.gz") {
			t.Fatalf("unexpected key suffix: %s", key)
		}
		gz, err := gzip.NewReader(strings.NewReader(string(compressed)))
		if err != nil {
			t.Fatalf("failed to open gzip reader for %s: %v", key, err)
		}
		raw, err := io.ReadAll(gz)
		_ = gz.Close()
		if err != nil {
			t.Fatalf("failed to read gzip body: %v", err)
		}
		lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
		if strings.Contains(key, "source=studyhub-telemetry/dt=2026-12-04/hr=06") && len(lines) != 2 {
			t.Fatalf("expected 2 lines in studyhub partition, got %d", len(lines))
		}
		if strings.Contains(key, "source=exam-telemetry/dt=2026-12-04/hr=07") && len(lines) != 1 {
			t.Fatalf("expected 1 line in exam partition, got %d", len(lines))
		}
	}
}
