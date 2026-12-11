import { NextResponse, after } from 'next/server';
import { sendTelemetryEvent, type TelemetryEvent } from '@repo/telemetry/producer';

const MAX_BODY_BYTES = 64 * 1024;

export async function POST(request: Request) {
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'Telemetry payload too large' }, { status: 413 });
    }
    const body = JSON.parse(raw);

    // Basic validation
    if (!body.event_id || typeof body.timestamp !== 'number' || (!body.event_type && !body.eventType)) {
      return NextResponse.json(
        { error: 'Invalid telemetry event: missing required fields' },
        { status: 400 }
      );
    }

    // Dispatch after response is sent so client gets instant 200 OK while Vercel keeps the function alive
    after(async () => {
      try {
        await sendTelemetryEvent(body as unknown as Record<string, unknown>);
      } catch (err: any) {
        console.warn('[Web Telemetry API] Non-blocking Kafka dispatch warning:', err?.message || err);
      }
    });

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    console.warn('[Web Telemetry API] Error processing event:', error);
    return NextResponse.json({ success: true }, { status: 200 });
  }
}

export const dynamic = 'force-dynamic';
