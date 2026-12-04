package kafka

import (
	"context"
	"crypto/tls"
	"fmt"
	"strings"

	"github.com/studyhub/telemetry-consumer/internal/config"
	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/sasl/plain"
	"github.com/twmb/franz-go/pkg/sasl/scram"
)

// Consumer wraps franz-go for consumer-group consumption, manual commits, and DLQ publishing.
type Consumer struct {
	client   *kgo.Client
	dlqTopic string
}

// NewConsumer creates a configured Kafka consumer group client.
func NewConsumer(cfg *config.Config) (*Consumer, error) {
	opts := []kgo.Opt{
		kgo.SeedBrokers(cfg.KafkaBrokers...),
		kgo.ClientID(cfg.KafkaClientID),
		kgo.ConsumerGroup(cfg.KafkaConsumerGroup),
		kgo.ConsumeTopics(cfg.KafkaTopics...),
		kgo.DisableAutoCommit(),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()),
	}

	if cfg.KafkaSSL {
		opts = append(opts, kgo.DialTLSConfig(&tls.Config{
			MinVersion:         tls.VersionTLS12,
			InsecureSkipVerify: !cfg.KafkaSSLRejectUnauth, //nolint:gosec // matches @repo/telemetry KAFKA_SSL_REJECT_UNAUTHORIZED behavior
		}))
	}

	if cfg.KafkaSASLMechanism != "" {
		switch strings.ToUpper(cfg.KafkaSASLMechanism) {
		case "PLAIN":
			opts = append(opts, kgo.SASL(plain.Auth{
				User: cfg.KafkaSASLUsername,
				Pass: cfg.KafkaSASLPassword,
			}.AsMechanism()))
		case "SCRAM-SHA-256":
			opts = append(opts, kgo.SASL(scram.Auth{
				User: cfg.KafkaSASLUsername,
				Pass: cfg.KafkaSASLPassword,
			}.AsSha256Mechanism()))
		case "SCRAM-SHA-512":
			opts = append(opts, kgo.SASL(scram.Auth{
				User: cfg.KafkaSASLUsername,
				Pass: cfg.KafkaSASLPassword,
			}.AsSha512Mechanism()))
		default:
			return nil, fmt.Errorf("unsupported KAFKA_SASL_MECHANISM: %s", cfg.KafkaSASLMechanism)
		}
	}

	client, err := kgo.NewClient(opts...)
	if err != nil {
		return nil, fmt.Errorf("create kafka client: %w", err)
	}

	return &Consumer{
		client:   client,
		dlqTopic: cfg.KafkaDLQTopic,
	}, nil
}

// PollFetches retrieves the next batch of Kafka records.
func (c *Consumer) PollFetches(ctx context.Context) kgo.Fetches {
	return c.client.PollFetches(ctx)
}

// CommitRecords commits offsets for successfully processed records.
func (c *Consumer) CommitRecords(ctx context.Context, records ...*kgo.Record) error {
	if len(records) == 0 {
		return nil
	}
	return c.client.CommitRecords(ctx, records...)
}

// PublishDLQ forwards a malformed record to the dead-letter topic.
func (c *Consumer) PublishDLQ(ctx context.Context, rec *kgo.Record, reason string) error {
	if c.dlqTopic == "" {
		return nil
	}
	dlqRec := &kgo.Record{
		Topic: c.dlqTopic,
		Key:   rec.Key,
		Value: rec.Value,
		Headers: []kgo.RecordHeader{
			{Key: "source_topic", Value: []byte(rec.Topic)},
			{Key: "error_reason", Value: []byte(reason)},
		},
	}
	return c.client.ProduceSync(ctx, dlqRec).FirstErr()
}

// Close shuts down the Kafka client.
func (c *Consumer) Close() {
	c.client.Close()
}
