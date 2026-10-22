import test from 'node:test';
import assert from 'node:assert/strict';
import { handleProxyRequest } from '../src/proxy.ts';
import type { Env } from '../src/worker.ts';

const url = 'https://worker.test/corsproxy?url=https%3A%2F%2Fvideo.sibnet.ru%2Fvideo.mp4';
function environment(fetch: (request: Request) => Promise<Response>) {
    return {
        ALLOWED_ORIGINS: '',
        DIRECTORY: { idFromName: () => 'directory', get: () => ({ fetch: async () => Response.json({ ok: true }) }) },
        PROXY_TEST: { fetch },
    } as unknown as Env;
}

test('media response bodies remain readable after the header deadline', async t => {
    const request = new Request(url);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let upstreamSignal!: AbortSignal;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const response = await handleProxyRequest(request, environment(async req => {
        upstreamSignal = req.signal;
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
            stream = controller;
            req.signal.addEventListener('abort', () => controller.error(req.signal.reason), { once: true });
        } }), { headers: { 'Content-Type': 'video/mp4' } });
    }));
    t.mock.timers.tick(20_000);
    assert.equal(upstreamSignal.aborted, false);
    stream.enqueue(new TextEncoder().encode('complete-media'));
    stream.close();
    assert.equal(await response.text(), 'complete-media');
});

test('a stalled upstream still times out before headers arrive', async t => {
    const request = new Request(url);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const pending = handleProxyRequest(request, environment(req => new Promise((_resolve, reject) => {
        req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
        began();
    })));
    await started;
    t.mock.timers.tick(15_000);
    const response = await pending;
    assert.equal(response.status, 504);
    assert.equal((await response.json()).code, 'UPSTREAM_TIMEOUT');
});

test('client cancellation still aborts the upstream after headers arrive', async () => {
    const client = new AbortController();
    let upstreamSignal!: AbortSignal;
    const response = await handleProxyRequest(new Request(url, { signal: client.signal }), environment(async req => {
        upstreamSignal = req.signal;
        return new Response(new ReadableStream({ start(controller) {
            req.signal.addEventListener('abort', () => controller.error(req.signal.reason), { once: true });
        } }));
    }));
    const reading = assert.rejects(response.text(), { name: 'AbortError' });
    client.abort();
    await reading;
    assert.equal(upstreamSignal.aborted, true);
});
