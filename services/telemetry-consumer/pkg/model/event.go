package model

import (
	"encoding/json"
	"fmt"
	"time"
)

// TelemetryEvent is the canonical, normalized event persisted to S3 or Postgres.
type TelemetryEvent struct {
	EventID          string    `json:"event_id"`
	EventTS          time.Time `json:"event_ts"`
	EventType        string    `json:"event_type"`
	SourceTopic      string    `json:"source_topic"`
	UserID           string    `json:"user_id,omitempty"`
	SessionID        string    `json:"session_id,omitempty"`
	AttemptID        string    `json:"attempt_id,omitempty"`
	PaperID          string    `json:"paper_id,omitempty"`
	QuestionID       string    `json:"question_id,omitempty"`
	OptionID         string    `json:"option_id,omitempty"`
	Subject          string    `json:"subject,omitempty"`
	Topic            string    `json:"topic,omitempty"`
	PageURL          string    `json:"page_url,omitempty"`
	TimeSpentSeconds float64   `json:"time_spent_seconds,omitempty"`
	Payload          string    `json:"payload"`
}

// rawEvent captures both snake_case and camelCase fields emitted by @repo/telemetry.
type rawEvent struct {
	EventID          string          `json:"event_id"`
	EventIDCamel     string          `json:"eventId"`
	Timestamp        float64         `json:"timestamp"`
	EventType        string          `json:"event_type"`
	EventTypeCamel   string          `json:"eventType"`
	UserID           string          `json:"user_id"`
	UserIDCamel      string          `json:"userId"`
	SessionID        string          `json:"session_id"`
	SessionIDCamel   string          `json:"sessionId"`
	AttemptID        string          `json:"attempt_id"`
	AttemptIDCamel   string          `json:"attemptId"`
	PaperID          string          `json:"paper_id"`
	PaperIDCamel     string          `json:"paperId"`
	QuestionID       string          `json:"question_id"`
	QuestionIDCamel  string          `json:"questionId"`
	OptionID         string          `json:"option_id"`
	OptionIDCamel    string          `json:"optionId"`
	Subject          string          `json:"subject"`
	Topic            string          `json:"topic"`
	TopicName        string          `json:"topic_name"`
	PageURL          string          `json:"page_url"`
	PageURLCamel     string          `json:"pageUrl"`
	TimeSpent        float64         `json:"time_spent_seconds"`
	TimeSpentCamel   float64         `json:"timeSpentSeconds"`
	Metadata         json.RawMessage `json:"metadata"`
	Payload          json.RawMessage `json:"payload"`
}

// Normalize parses a raw Kafka message payload into a canonical TelemetryEvent.
func Normalize(rawBytes []byte, sourceTopic string) (TelemetryEvent, error) {
	if len(rawBytes) == 0 {
		return TelemetryEvent{}, fmt.Errorf("empty event payload")
	}

	var raw rawEvent
	if err := json.Unmarshal(rawBytes, &raw); err != nil {
		return TelemetryEvent{}, fmt.Errorf("invalid json: %w", err)
	}

	eventID := coalesce(raw.EventID, raw.EventIDCamel)
	eventType := coalesce(raw.EventType, raw.EventTypeCamel)
	if eventID == "" || eventType == "" {
		return TelemetryEvent{}, fmt.Errorf("missing required event_id or event_type")
	}

	ts := time.Now().UTC()
	if raw.Timestamp > 0 {
		// @repo/telemetry uses Date.now() (epoch milliseconds)
		ms := int64(raw.Timestamp)
		if ms < 1_000_000_000_000 {
			// Handle seconds if ever sent in seconds
			ts = time.Unix(ms, 0).UTC()
		} else {
			ts = time.UnixMilli(ms).UTC()
		}
	}

	timeSpent := raw.TimeSpent
	if timeSpent == 0 && raw.TimeSpentCamel != 0 {
		timeSpent = raw.TimeSpentCamel
	}

	payloadStr := string(rawBytes)
	if len(raw.Payload) > 0 && string(raw.Payload) != "null" {
		payloadStr = string(raw.Payload)
	} else if len(raw.Metadata) > 0 && string(raw.Metadata) != "null" {
		payloadStr = string(raw.Metadata)
	}

	return TelemetryEvent{
		EventID:          eventID,
		EventTS:          ts,
		EventType:        eventType,
		SourceTopic:      sourceTopic,
		UserID:           coalesce(raw.UserID, raw.UserIDCamel),
		SessionID:        coalesce(raw.SessionID, raw.SessionIDCamel),
		AttemptID:        coalesce(raw.AttemptID, raw.AttemptIDCamel),
		PaperID:          coalesce(raw.PaperID, raw.PaperIDCamel),
		QuestionID:       coalesce(raw.QuestionID, raw.QuestionIDCamel),
		OptionID:         coalesce(raw.OptionID, raw.OptionIDCamel),
		Subject:          raw.Subject,
		Topic:            coalesce(raw.Topic, raw.TopicName),
		PageURL:          coalesce(raw.PageURL, raw.PageURLCamel),
		TimeSpentSeconds: timeSpent,
		Payload:          payloadStr,
	}, nil
}

func coalesce(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}
