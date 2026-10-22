import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomEngine, MAX_ROOM_PARTICIPANTS, DISCONNECTED_RETENTION_MS } from '../src/domain.ts';
import { RoomObject } from '../src/objects.ts';
import type { Env } from '../src/worker.ts';

function room() {
    const host = { profileId: 1, login: 'Host', avatar: null };
    const engine = RoomEngine.create({ roomId: 'retention-room', joinCode: 'ABCDEFGH', title: 'Retention', visibility: 'private', host }, 1000);
    engine.connect(host, 1000);
    return engine;
}

test('room capacity rejects new identities while allowing existing members to reconnect', () => {
    const engine = room();
    for (let id = 2; id <= MAX_ROOM_PARTICIPANTS; id++) engine.connect({ profileId: id, login: `User${id}`, avatar: null }, 1000);
    const before = engine.exportData();
    assert.throws(() => engine.connect({ profileId: 999, login: 'Overflow', avatar: null }, 1000), /ROOM_FULL/);
    assert.deepEqual(engine.exportData(), before);
    engine.disconnect(2, 1001);
    engine.connect({ profileId: 2, login: 'Reconnected', avatar: null }, 1002);
    assert.equal(engine.state.participants.length, MAX_ROOM_PARTICIPANTS);
    assert.equal(engine.state.participants.find(p => p.profileId === 2)?.connected, true);
});

test('disconnected presence expires on a durable deadline and frees capacity', () => {
    const engine = room();
    for (let id = 2; id <= MAX_ROOM_PARTICIPANTS; id++) {
        engine.connect({ profileId: id, login: `User${id}`, avatar: null }, 1000);
        engine.disconnect(id, 1001);
    }
    assert.equal(engine.nextDeadline(), 1001 + DISCONNECTED_RETENTION_MS);
    engine.tick(1000 + DISCONNECTED_RETENTION_MS);
    assert.equal(engine.state.participants.length, MAX_ROOM_PARTICIPANTS);
    const restored = new RoomEngine(engine.exportData());
    restored.tick(1001 + DISCONNECTED_RETENTION_MS);
    assert.deepEqual(restored.state.participants.map(p => p.profileId), [1]);
    assert.equal(restored.nextDeadline(), null);
    restored.connect({ profileId: 999, login: 'New visitor', avatar: null }, 1002 + DISCONNECTED_RETENTION_MS);
    assert.equal(restored.state.participants.length, 2);
});

test('thousands of expired visitors do not accumulate in long-lived room snapshots', () => {
    const engine = room();
    for (let id = 2; id <= 2001; id++) {
        const now = 1000 + id * DISCONNECTED_RETENTION_MS;
        engine.tick(now);
        engine.connect({ profileId: id, login: `Visitor${id}`, avatar: null }, now);
        engine.disconnect(id, now);
    }
    assert.ok(engine.state.participants.length <= 2);
    assert.ok(JSON.stringify(engine.exportData()).length < 2000);
});

async function object(engine: RoomEngine, entries: [string, unknown][] = []) {
    const data = new Map<string, unknown>([['engine', engine.exportData()], ...entries]);
    let ready!: Promise<void>;
    const ctx = {
        storage: {
            async get(key: string) { return structuredClone(data.get(key)); },
            async put(key: string | Record<string, unknown>, value?: unknown) {
                for (const [name, item] of typeof key === 'string' ? [[key, value]] : Object.entries(key)) data.set(name as string, structuredClone(item));
            },
            async delete(key: string) { return data.delete(key); },
            async list(options: { prefix: string; limit: number }) { return new Map([...data].filter(([key]) => key.startsWith(options.prefix)).slice(0, options.limit)); },
            async setAlarm() {}, async deleteAlarm() {},
        },
        getWebSockets: () => [],
        blockConcurrencyWhile(fn: () => Promise<void>) { ready = fn(); return ready; },
    } as unknown as ConstructorParameters<typeof RoomObject>[0];
    const env = { DIRECTORY: { idFromName: () => 'directory', get: () => ({ fetch: async () => Response.json({ ok: true }) }) } } as unknown as Env;
    const roomObject = new RoomObject(ctx, env);
    await ready;
    return roomObject;
}

test('capacity is enforced both when issuing tickets and when redeeming an earlier ticket', async () => {
    const engine = room();
    for (let id = 2; id <= MAX_ROOM_PARTICIPANTS; id++) engine.connect({ profileId: id, login: `User${id}`, avatar: null }, Date.now());
    const ticket = '12345678-1234-1234-1234-123456789abc';
    const profile = { profileId: 999, login: 'Overflow', avatar: null };
    const adapter = await object(engine, [[`ticket:${ticket}`, { profile, expiresAt: Date.now() + 30_000 }]]);
    const issued = await adapter.fetch(new Request('https://internal/ticket', { method: 'POST', body: JSON.stringify({ profile, code: 'ABCDEFGH' }) }));
    assert.equal(issued.status, 409);
    assert.equal((await issued.json()).code, 'ROOM_FULL');
    const redeemed = await adapter.fetch(new Request(`https://internal/ws?ticket=${ticket}`, { headers: { Upgrade: 'websocket' } }));
    assert.equal(redeemed.status, 409);
    assert.equal((await redeemed.json()).code, 'ROOM_FULL');
});

test('expired private membership requires the invitation code again', async () => {
    const engine = room();
    const profile = { profileId: 2, login: 'Guest', avatar: null };
    const old = Date.now() - DISCONNECTED_RETENTION_MS - 1;
    engine.connect(profile, old);
    engine.disconnect(2, old);
    const adapter = await object(engine);
    const request = (code?: string) => new Request('https://internal/ticket', { method: 'POST', body: JSON.stringify({ profile, code }) });
    assert.equal((await adapter.fetch(request())).status, 403);
    assert.equal((await adapter.fetch(request('ABCDEFGH'))).status, 200);
});
