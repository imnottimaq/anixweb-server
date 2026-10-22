import test from 'node:test';
import assert from 'node:assert/strict';
import { readBoundedStream } from '../src/attachments.ts';
import worker, { type Env } from '../src/worker.ts';

test('oversized open-ended uploads are cancelled without waiting for EOF', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(11)); },
        cancel() { cancelled = true; },
    });
    await assert.rejects(readBoundedStream(stream, 10), error => (error as { code: string }).code === 'BODY_TOO_LARGE');
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
});

test('oversized upload draining stops at a bounded byte overage', async () => {
    let cancelled = false, pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) { pulls++; controller.enqueue(new Uint8Array(64 * 1024)); },
        cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await assert.rejects(readBoundedStream(stream, 0), error => (error as { code: string }).code === 'BODY_TOO_LARGE');
    assert.equal(cancelled, true);
    assert.ok(pulls <= 2);
});

test('declared oversized uploads can be drained within the byte budget without retaining a file', async () => {
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(100)); controller.close(); } });
    const result = await readBoundedStream(stream, 100, { discard: true });
    assert.equal(result.byteLength, 0);
});

test('pending uploads have an overall deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const pending = assert.rejects(readBoundedStream(stream, 100), error => (error as { code: string }).code === 'UPLOAD_TIMEOUT');
    t.mock.timers.tick(30_000);
    await pending;
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
});

test('client cancellation releases an outstanding upload read', async () => {
    const controller = new AbortController();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const pending = assert.rejects(readBoundedStream(stream, 100, { signal: controller.signal }), error => (error as { code: string }).code === 'READ_ERROR');
    controller.abort();
    await pending;
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
});

test('unauthenticated oversized attachment requests are rejected before reading their bodies', async () => {
    let reads = 0, cancelled = false;
    const body = new ReadableStream<Uint8Array>({
        pull(controller) { reads++; controller.enqueue(new Uint8Array(64 * 1024)); },
        cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const request = new Request('https://example.test/api/v2/rooms/12345678-1234-1234-1234-123456789abc/attachments', {
        method: 'POST', headers: { 'Content-Length': '6000000' }, body, duplex: 'half',
    } as RequestInit);
    const response = await worker.fetch(request, { SESSION_SECRET: 'fixture-secret-with-at-least-32-characters', ALLOWED_ORIGINS: '' } as Env);
    assert.equal(response.status, 401);
    assert.equal(reads, 0);
    assert.equal(cancelled, true);
});
