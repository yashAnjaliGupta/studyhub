package storage

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"sync"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/google/uuid"
	"github.com/studyhub/telemetry-consumer/internal/config"
	"github.com/studyhub/telemetry-consumer/internal/model"
)

// S3ClientAPI abstracts S3 operations for unit testing.
type S3ClientAPI interface {
	PutObject(ctx context.Context, params *s3.PutObjectInput, optFns ...func(*s3.Options)) (*s3.PutObjectOutput, error)
	HeadBucket(ctx context.Context, params *s3.HeadBucketInput, optFns ...func(*s3.Options)) (*s3.HeadBucketOutput, error)
}

// S3Storage writes gzipped JSONL event batches partitioned by source, date, and hour.
type S3Storage struct {
	client S3ClientAPI
	bucket string
	prefix string
}

// NewS3Storage initializes an AWS S3 storage backend from service config.
func NewS3Storage(ctx context.Context, cfg *config.Config) (*S3Storage, error) {
	awsCfg, err := awsconfig.LoadDefaultConfig(ctx, awsconfig.WithRegion(cfg.AWSRegion))
	if err != nil {
		return nil, fmt.Errorf("load aws config: %w", err)
	}

	client := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		if cfg.S3Endpoint != "" {
			o.BaseEndpoint = aws.String(cfg.S3Endpoint)
		}
		o.UsePathStyle = cfg.S3ForcePathStyle
	})

	return &S3Storage{
		client: client,
		bucket: cfg.S3Bucket,
		prefix: cfg.S3Prefix,
	}, nil
}

// NewS3StorageWithClient constructs an S3Storage with an injected client (useful for tests).
func NewS3StorageWithClient(client S3ClientAPI, bucket, prefix string) *S3Storage {
	return &S3Storage{
		client: client,
		bucket: bucket,
		prefix: prefix,
	}
}

type partitionKey struct {
	source string
	dt     string
	hr     string
}

// InsertBatch groups events by Hive-style partition (source, dt, hr), gzips each
// partition as JSONL, and uploads them concurrently to S3.
func (s *S3Storage) InsertBatch(ctx context.Context, events []model.TelemetryEvent) (BatchResult, error) {
	if len(events) == 0 {
		return BatchResult{}, nil
	}

	groups := make(map[partitionKey][]model.TelemetryEvent)
	for _, ev := range events {
		ts := ev.EventTS.UTC()
		src := ev.SourceTopic
		if src == "" {
			src = "unknown"
		}
		pk := partitionKey{
			source: src,
			dt:     ts.Format("2006-01-02"),
			hr:     ts.Format("15"),
		}
		groups[pk] = append(groups[pk], ev)
	}

	var (
		wg          sync.WaitGroup
		mu          sync.Mutex
		totalBytes  int64
		firstErr    error
	)

	for pk, group := range groups {
		wg.Add(1)
		go func(k partitionKey, items []model.TelemetryEvent) {
			defer wg.Done()

			compressed, err := encodeGzipJSONL(items)
			if err != nil {
				mu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				mu.Unlock()
				return
			}

			objectKey := fmt.Sprintf("%s/source=%s/dt=%s/hr=%s/%s.jsonl.gz",
				s.prefix, k.source, k.dt, k.hr, uuid.NewString())

			_, err = s.client.PutObject(ctx, &s3.PutObjectInput{
				Bucket:          aws.String(s.bucket),
				Key:             aws.String(objectKey),
				Body:            bytes.NewReader(compressed),
				ContentType:     aws.String("application/x-ndjson"),
				ContentEncoding: aws.String("gzip"),
			})
			if err != nil {
				mu.Lock()
				if firstErr == nil {
					firstErr = fmt.Errorf("s3 put %s: %w", objectKey, err)
				}
				mu.Unlock()
				return
			}

			mu.Lock()
			totalBytes += int64(len(compressed))
			mu.Unlock()
		}(pk, group)
	}

	wg.Wait()
	if firstErr != nil {
		return BatchResult{}, firstErr
	}

	return BatchResult{
		EventsWritten: int64(len(events)),
		BytesWritten:  totalBytes,
	}, nil
}

// Ping verifies access to the target S3 bucket.
func (s *S3Storage) Ping(ctx context.Context) error {
	_, err := s.client.HeadBucket(ctx, &s3.HeadBucketInput{
		Bucket: aws.String(s.bucket),
	})
	if err != nil {
		return fmt.Errorf("s3 head bucket %q: %w", s.bucket, err)
	}
	return nil
}

// Close is a no-op for S3.
func (s *S3Storage) Close() error {
	return nil
}

func encodeGzipJSONL(events []model.TelemetryEvent) ([]byte, error) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)

	for _, ev := range events {
		line, err := json.Marshal(ev)
		if err != nil {
			_ = gz.Close()
			return nil, fmt.Errorf("marshal event %s: %w", ev.EventID, err)
		}
		if _, err := gz.Write(line); err != nil {
			_ = gz.Close()
			return nil, fmt.Errorf("gzip write: %w", err)
		}
		if _, err := gz.Write([]byte{'\n'}); err != nil {
			_ = gz.Close()
			return nil, fmt.Errorf("gzip newline: %w", err)
		}
	}

	if err := gz.Close(); err != nil {
		return nil, fmt.Errorf("gzip close: %w", err)
	}
	return buf.Bytes(), nil
}
