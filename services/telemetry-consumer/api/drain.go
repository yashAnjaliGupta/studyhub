package handler

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"time"

	"github.com/studyhub/telemetry-consumer/internal/config"
	"github.com/studyhub/telemetry-consumer/internal/kafka"
	"github.com/studyhub/telemetry-consumer/internal/pipeline"
	"github.com/studyhub/telemetry-consumer/internal/storage"
)

// Handler is the Vercel Serverless Function entrypoint triggered daily by Vercel Cron.
func Handler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	if cronSecret := os.Getenv("CRON_SECRET"); cronSecret != "" {
		if r.Header.Get("Authorization") != "Bearer "+cronSecret {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "unauthorized"})
			return
		}
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))

	cfg, err := config.Load()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	drainTimeout := 25 * time.Second
	if raw := os.Getenv("DRAIN_MAX_DURATION"); raw != "" {
		if parsed, parseErr := time.ParseDuration(raw); parseErr == nil && parsed > 0 {
			drainTimeout = parsed
		}
	}

	idleTimeout := 4 * time.Second
	if raw := os.Getenv("DRAIN_IDLE_TIMEOUT"); raw != "" {
		if parsed, parseErr := time.ParseDuration(raw); parseErr == nil && parsed > 0 {
			idleTimeout = parsed
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), drainTimeout)
	defer cancel()

	var store storage.Storage
	switch cfg.StorageDriver {
	case "s3":
		store, err = storage.NewS3Storage(ctx, cfg)
	case "postgres":
		store, err = storage.NewPostgresStorage(ctx, cfg.PostgresDSN)
	}
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "storage init failed: " + err.Error()})
		return
	}
	defer func() { _ = store.Close() }()

	consumer, err := kafka.NewConsumer(cfg)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "kafka init failed: " + err.Error()})
		return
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

	start := time.Now()
	snap, err := proc.DrainOnce(ctx, idleTimeout)
	if err != nil {
		logger.Error("cron drain failed", "err", err)
		w.WriteHeader(http.StatusInternalServerError)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":      "error",
			"error":       err.Error(),
			"metrics":     snap,
			"duration_ms": time.Since(start).Milliseconds(),
		})
		return
	}

	logger.Info("cron drain completed",
		"events_consumed", snap.EventsConsumed,
		"events_written", snap.EventsWritten,
		"bytes_written", snap.BytesWritten,
		"dlq_count", snap.DLQCount,
		"duration_ms", time.Since(start).Milliseconds(),
	)

	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"status":      "ok",
		"metrics":     snap,
		"duration_ms": time.Since(start).Milliseconds(),
	})
}
