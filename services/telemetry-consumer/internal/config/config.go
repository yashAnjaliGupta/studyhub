package config

import (
	"bufio"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config holds runtime configuration for the telemetry consumer service.
type Config struct {
	// Kafka settings
	KafkaBrokers              []string
	KafkaTopics               []string
	KafkaDLQTopic             string
	KafkaConsumerGroup        string
	KafkaClientID             string
	KafkaSSL                  bool
	KafkaSSLRejectUnauth      bool
	KafkaSASLMechanism        string
	KafkaSASLUsername         string
	KafkaSASLPassword         string

	// Storage settings ("s3" or "postgres")
	StorageDriver      string
	AWSRegion          string
	S3Bucket           string
	S3Prefix           string
	S3Endpoint         string
	S3ForcePathStyle   bool
	PostgresDSN        string

	// Concurrency & batching
	WorkerCount   int
	ChannelBuffer int
	BatchSize     int
	FlushInterval time.Duration

	// HTTP observability
	HTTPAddr string
}

// Load reads configuration from .env (if present) and environment variables with sensible defaults.
func Load() (*Config, error) {
	loadDotEnv(".env")

	brokersRaw := firstNonEmpty(os.Getenv("KAFKA_BROKERS"), os.Getenv("KAFKA_BOOTSTRAP_SERVERS"), "localhost:9092")
	topicsRaw := firstNonEmpty(os.Getenv("KAFKA_TOPICS"), "studyhub-telemetry,testhub-telemetry,exam-telemetry,web_telemetry")

	cfg := &Config{
		KafkaBrokers:         splitCSV(brokersRaw),
		KafkaTopics:          splitCSV(topicsRaw),
		KafkaDLQTopic:        firstNonEmpty(os.Getenv("KAFKA_DLQ_TOPIC"), "telemetry-dlq"),
		KafkaConsumerGroup:   firstNonEmpty(os.Getenv("KAFKA_CONSUMER_GROUP"), "studyhub-telemetry-consumer"),
		KafkaClientID:        firstNonEmpty(os.Getenv("KAFKA_CLIENT_ID"), "studyhub-telemetry-consumer"),
		KafkaSSL:             parseBool(os.Getenv("KAFKA_SSL"), false) || os.Getenv("KAFKA_SASL_MECHANISM") != "",
		KafkaSSLRejectUnauth: parseBool(os.Getenv("KAFKA_SSL_REJECT_UNAUTHORIZED"), false),
		KafkaSASLMechanism:   strings.ToUpper(strings.TrimSpace(os.Getenv("KAFKA_SASL_MECHANISM"))),
		KafkaSASLUsername:    os.Getenv("KAFKA_SASL_USERNAME"),
		KafkaSASLPassword:    os.Getenv("KAFKA_SASL_PASSWORD"),

		StorageDriver:    strings.ToLower(firstNonEmpty(os.Getenv("TELEMETRY_DB_DRIVER"), "s3")),
		AWSRegion:        firstNonEmpty(os.Getenv("AWS_REGION"), "us-east-1"),
		S3Bucket:         firstNonEmpty(os.Getenv("S3_TELEMETRY_BUCKET"), os.Getenv("AWS_BUCKET_NAME")),
		S3Prefix:         strings.Trim(firstNonEmpty(os.Getenv("S3_TELEMETRY_PREFIX"), "telemetry"), "/"),
		S3Endpoint:       os.Getenv("S3_ENDPOINT_URL"),
		S3ForcePathStyle: parseBool(os.Getenv("S3_FORCE_PATH_STYLE"), false),
		PostgresDSN:      firstNonEmpty(os.Getenv("TELEMETRY_POSTGRES_DSN"), os.Getenv("DATABASE_URL")),

		WorkerCount:   parseInt(os.Getenv("WORKER_COUNT"), 8),
		ChannelBuffer: parseInt(os.Getenv("CHANNEL_BUFFER"), 4096),
		BatchSize:     parseInt(os.Getenv("BATCH_SIZE"), 2000),
		FlushInterval: parseDuration(os.Getenv("FLUSH_INTERVAL"), 30*time.Second),

		HTTPAddr: firstNonEmpty(os.Getenv("HTTP_ADDR"), ":8080"),
	}

	if len(cfg.KafkaBrokers) == 0 {
		return nil, fmt.Errorf("KAFKA_BROKERS cannot be empty")
	}
	if len(cfg.KafkaTopics) == 0 {
		return nil, fmt.Errorf("KAFKA_TOPICS cannot be empty")
	}
	if cfg.StorageDriver == "s3" && cfg.S3Bucket == "" {
		return nil, fmt.Errorf("S3_TELEMETRY_BUCKET is required when TELEMETRY_DB_DRIVER=s3")
	}
	if cfg.StorageDriver == "postgres" && cfg.PostgresDSN == "" {
		return nil, fmt.Errorf("TELEMETRY_POSTGRES_DSN or DATABASE_URL is required when TELEMETRY_DB_DRIVER=postgres")
	}
	if cfg.StorageDriver != "s3" && cfg.StorageDriver != "postgres" {
		return nil, fmt.Errorf("unsupported TELEMETRY_DB_DRIVER: %q (must be 's3' or 'postgres')", cfg.StorageDriver)
	}

	return cfg, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func splitCSV(raw string) []string {
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func parseBool(raw string, def bool) bool {
	if strings.TrimSpace(raw) == "" {
		return def
	}
	b, err := strconv.ParseBool(strings.TrimSpace(raw))
	if err != nil {
		return def
	}
	return b
}

func parseInt(raw string, def int) int {
	if strings.TrimSpace(raw) == "" {
		return def
	}
	v, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || v <= 0 {
		return def
	}
	return v
}

func parseDuration(raw string, def time.Duration) time.Duration {
	if strings.TrimSpace(raw) == "" {
		return def
	}
	d, err := time.ParseDuration(strings.TrimSpace(raw))
	if err != nil || d <= 0 {
		return def
	}
	return d
}

func loadDotEnv(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key := strings.TrimSpace(k)
		val := strings.TrimSpace(v)
		if len(val) >= 2 && ((val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'')) {
			val = val[1 : len(val)-1]
		}
		if os.Getenv(key) == "" {
			_ = os.Setenv(key, val)
		}
	}
}
