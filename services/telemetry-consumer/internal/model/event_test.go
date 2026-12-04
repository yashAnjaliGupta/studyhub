package model

import (
	"testing"
)

func TestNormalize_StudyHubSnakeCase(t *testing.T) {
	raw := []byte(`{
		"event_id": "evt-1",
		"timestamp": 1733290000123,
		"event_type": "page_viewed",
		"user_id": "u-101",
		"session_id": "s-202",
		"page_url": "/chapters/physics-1",
		"topic": "Kinematics",
		"metadata": {"scroll": 0.75}
	}`)

	ev, err := Normalize(raw, "studyhub-telemetry")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if ev.EventID != "evt-1" || ev.EventType != "page_viewed" || ev.UserID != "u-101" || ev.SessionID != "s-202" {
		t.Fatalf("unexpected normalized fields: %+v", ev)
	}
	if ev.SourceTopic != "studyhub-telemetry" {
		t.Fatalf("expected source_topic studyhub-telemetry, got %s", ev.SourceTopic)
	}
	if ev.EventTS.UnixMilli() != 1733290000123 {
		t.Fatalf("expected timestamp 1733290000123, got %d", ev.EventTS.UnixMilli())
	}
	if ev.Payload != `{"scroll": 0.75}` {
		t.Fatalf("unexpected payload: %s", ev.Payload)
	}
}

func TestNormalize_TestHubCamelCase(t *testing.T) {
	raw := []byte(`{
		"event_id": "evt-2",
		"timestamp": 1733290005000,
		"eventType": "answer_selected",
		"userId": "u-999",
		"sessionId": "s-888",
		"attemptId": "att-1",
		"paperId": "jee-2024",
		"questionId": "q-17",
		"optionId": "opt-b",
		"subject": "Physics",
		"timeSpentSeconds": 42.5,
		"payload": {"optionId": "opt-b"}
	}`)

	ev, err := Normalize(raw, "exam-telemetry")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if ev.EventType != "answer_selected" || ev.AttemptID != "att-1" || ev.PaperID != "jee-2024" || ev.QuestionID != "q-17" {
		t.Fatalf("unexpected camelCase normalization: %+v", ev)
	}
	if ev.TimeSpentSeconds != 42.5 {
		t.Fatalf("expected 42.5s, got %v", ev.TimeSpentSeconds)
	}
}

func TestNormalize_Errors(t *testing.T) {
	if _, err := Normalize([]byte(`{invalid`), "exam-telemetry"); err == nil {
		t.Fatal("expected error for invalid json")
	}
	if _, err := Normalize([]byte(`{"timestamp": 1733290000000}`), "exam-telemetry"); err == nil {
		t.Fatal("expected error when event_id and event_type are missing")
	}
}
