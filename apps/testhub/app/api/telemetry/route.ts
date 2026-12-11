import { NextResponse, after } from 'next/server';
import { sendTelemetryEvent, sendTelemetryBatch, isExamTelemetryEvent } from '@repo/telemetry/producer';

const MAX_BODY_BYTES = 256 * 1024;
const MAX_BATCH_EVENTS = 200;

export async function POST(request: Request) {
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'Telemetry payload too large' }, { status: 413 });
    }
    const body = JSON.parse(raw);

    // Support both single event and batch of events
    if (Array.isArray(body)) {
      if (body.length === 0) {
        return NextResponse.json({ success: true, count: 0 });
      }
      if (body.length > MAX_BATCH_EVENTS) {
        return NextResponse.json({ error: `At most ${MAX_BATCH_EVENTS} events per batch` }, { status: 413 });
      }
      await sendTelemetryBatch(body as Record<string, unknown>[]);
      return NextResponse.json({ success: true, count: body.length }, { status: 200 });
    }

    // Basic validation for single event
    if (!body.event_id || typeof body.timestamp !== 'number' || (!body.event_type && !body.eventType)) {
      return NextResponse.json(
        { error: 'Invalid telemetry event: missing required event_id, timestamp, or event_type' },
        { status: 400 }
      );
    }

    // Dispatch after response is sent so client gets instant 200 OK while Vercel keeps the function alive
    after(async () => {
      try {
        await sendTelemetryEvent(body as Record<string, unknown>);
      } catch (err: any) {
        console.warn('[TestHub Telemetry API] Non-blocking dispatch warning:', err?.message || err);
      }
    });

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error: any) {
    console.warn('[TestHub Telemetry API] Error processing telemetry event:', error?.message || error);
    return NextResponse.json({ success: true }, { status: 200 });
  }
}

export const dynamic = 'force-dynamic';
