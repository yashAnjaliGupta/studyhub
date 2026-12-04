package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/studyhub/telemetry-consumer/internal/config"
	"github.com/studyhub/telemetry-consumer/internal/kafka"
	"github.com/studyhub/telemetry-consumer/internal/pipeline"
	"github.com/studyhub/telemetry-consumer/internal/storage"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))

	cfg, err := config.Load()
	if err != nil {
		logger.Error("configuration error", "err", err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	store, err := initStorage(ctx, cfg)
	if err != nil {
		logger.Error("storage initialization failed", "driver", cfg.StorageDriver, "err", err)
		os.Exit(1)
	}
	defer func() {
		if err := store.Close(); err != nil {
			logger.Warn("storage close error", "err", err)
		}
	}()

	consumer, err := kafka.NewConsumer(cfg)
	if err != nil {
		logger.Error("kafka consumer initialization failed", "err", err)
		os.Exit(1)
	}
	defer consumer.Close()

	proc := pipeline.NewProcessor(
		consumer,
		store,
		logger,
		cfg.WorkerCount,
		cfg.ChannelBuffer,
		cfg.BatchSize,
		cfg.FlushInterval,
	)

	srv := startObservabilityServer(cfg.HTTPAddr, store, proc, logger)
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	logger.Info("telemetry consumer started",
		"driver", cfg.StorageDriver,
		"topics", cfg.KafkaTopics,
		"group", cfg.KafkaConsumerGroup,
		"workers", cfg.WorkerCount,
		"batch_size", cfg.BatchSize,
		"flush_interval", cfg.FlushInterval.String(),
		"http_addr", cfg.HTTPAddr,
	)

	if err := proc.Run(ctx); err != nil {
		logger.Error("pipeline exited with error", "err", err)
		os.Exit(1)
	}
	logger.Info("telemetry consumer shut down cleanly")
}

func initStorage(ctx context.Context, cfg *config.Config) (storage.Storage, error) {
	switch cfg.StorageDriver {
	case "s3":
		return storage.NewS3Storage(ctx, cfg)
	case "postgres":
		return storage.NewPostgresStorage(ctx, cfg.PostgresDSN)
	default:
		return nil, errors.New("unsupported storage driver: " + cfg.StorageDriver)
	}
}

func startObservabilityServer(addr string, store storage.Storage, proc *pipeline.Processor, logger *slog.Logger) *http.Server {
	mux := http.NewServeMux()

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		pingCtx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()

		if err := store.Ping(pingCtx); err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "unhealthy",
				"error":  err.Error(),
			})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok"})
	})

	mux.HandleFunc("/metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(proc.Metrics().Snapshot())
	})

	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("observability server error", "err", err)
		}
	}()

	return srv
}
