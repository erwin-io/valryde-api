import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { CloudinaryRoadNetworkService, encodeRoadNetworkAsset, loadRoadNetworkPackage, roadNetworkConfig } from '../src/services/road-network-service.js';
import { MemoryIdentityRepository } from './support/memory-identity-repository.js';

const config = { cloudName: 'mock-cloud', apiKey: '123', apiSecret: 'mock-secret' };
const data = gzipSync(Buffer.from('{"fixture":true}'));
const sourceMetadata = { region: 'cebu' as const, sha256: createHash('sha256').update(data).digest('hex'), sourceDate: '2026-12-23', bytes: data.length };
const source = { metadata: sourceMetadata, data };
const packageLoader = async () => source;
const asset = encodeRoadNetworkAsset(source);
const prepared = asset.metadata;
const id = 'valryde/road-network/cebu-current.json';
const resource = (sha256 = prepared.sha256, version = 123) => ({ public_id: id, resource_type: 'raw', type: 'upload', version,
  bytes: asset.data.length, secure_url: `https://res.cloudinary.com/mock-cloud/raw/upload/v${version}/${id}`,
  context: { custom: { sha256, region: 'cebu', sourceDate: prepared.sourceDate } } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const mock = (respond: (url: string, init?: RequestInit) => Response) => (async (url: string, init?: RequestInit) => respond(url, init)) as typeof fetch;

describe('road network shared snapshot', () => {
  it('stores a genuine JSON envelope and preserves the exact gzip bytes', async () => {
    const envelope = JSON.parse(asset.data.toString('utf8')) as { format: string; encoding: string; data: string };
    expect(envelope).toMatchObject({ format: 'valryde-road-package-v1', encoding: 'gzip-base64' });
    expect(Buffer.from(envelope.data, 'base64')).toEqual(data);
    const real = await loadRoadNetworkPackage();
    expect(real).not.toBeNull();
    const packaged = encodeRoadNetworkAsset(real!);
    expect(packaged.data.length).toBeLessThanOrEqual(10_000_000);
    expect(packaged.metadata.sha256).toBe(createHash('sha256').update(packaged.data).digest('hex'));
  });
  it('does not call the provider when configuration is incomplete', async () => {
    expect(roadNetworkConfig({ CLOUDINARY_CLOUD_NAME: 'test' })).toBeUndefined();
    const service = new CloudinaryRoadNetworkService(undefined, mock(() => { throw Error('not allowed'); }), packageLoader);
    expect(await service.status()).toMatchObject({ available: false, active: null, prepared });
    await expect(service.import()).rejects.toMatchObject({ code: 'ROAD_NETWORK_UNAVAILABLE' });
  });
  it('validates manifest chunks and rejects traversal, altered bytes, and absent manifests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'road-network-'));
    try {
      expect(await loadRoadNetworkPackage(root)).toBeNull();
      await writeFile(join(root, 'one.b64'), data.subarray(0, 3).toString('base64'));
      await writeFile(join(root, 'two.b64'), data.subarray(3).toString('base64'));
      await writeFile(join(root, 'manifest.json'), JSON.stringify({ ...sourceMetadata, chunks: ['one.b64', 'two.b64'] }));
      expect(await loadRoadNetworkPackage(root)).toEqual({ metadata: sourceMetadata, data });
      await writeFile(join(root, 'two.b64'), Buffer.from('wrong').toString('base64'));
      await expect(loadRoadNetworkPackage(root)).rejects.toMatchObject({ code: 'ROAD_NETWORK_UNAVAILABLE' });
      await writeFile(join(root, 'manifest.json'), JSON.stringify({ ...sourceMetadata, chunks: ['../escape.b64'] }));
      await expect(loadRoadNetworkPackage(root)).rejects.toMatchObject({ code: 'ROAD_NETWORK_UNAVAILABLE' });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('reports a valid empty storage then uploads authenticated data and verifies version through Admin API; same SHA is idempotent', async () => {
    let stored = false; let uploads = 0;
    const service = new CloudinaryRoadNetworkService(config, mock((url, init) => {
      expect(url.startsWith('https://api.cloudinary.com/v1_1/mock-cloud/')).toBe(true);
      if (init?.method === 'POST') {
        uploads++;
        const body = init.body as FormData;
        expect(body.get('public_id')).toBe(id);
        expect(body.get('overwrite')).toBe('true');
        expect((init.headers as Record<string,string>).Authorization).toBe(`Basic ${Buffer.from('123:mock-secret').toString('base64')}`);
        expect(body.get('signature')).toBeNull();
        expect(body.get('api_key')).toBeNull();
        expect(body.get('file')).toBeInstanceOf(Blob);
        expect((body.get('file') as Blob).type).toBe('application/json');
        expect((body.get('file') as Blob).size).toBe(asset.data.length);
        expect([...body.values()]).not.toContain(config.apiSecret);
        stored = true; return json(resource());
      }
      expect((init?.headers as Record<string,string>).Authorization).toMatch(/^Basic /);
      return stored ? json(resource()) : json({}, 404);
    }), packageLoader);
    expect(await service.status()).toMatchObject({ available: true, active: null, prepared });
    expect(await service.import()).toMatchObject({ available: true, active: { ...prepared, version: '123' }, prepared });
    await service.import(); expect(uploads).toBe(1);
  });
  it('does not overwrite when prior version is unknown, nor delete when provider upload rejects', async () => {
    let bad = true; const methods: string[] = [];
    const old = resource('1'.repeat(64), 100);
    const service = new CloudinaryRoadNetworkService(config, mock((_url, init) => {
      methods.push(init?.method ?? 'GET');
      if (bad) return json({ error: 'mock-secret' }, 500);
      return init?.method === 'POST' ? json({ error: 'mock-secret' }, 400) : json(old);
    }), packageLoader);
    await expect(service.import()).rejects.toMatchObject({ message: 'Road network data is unavailable' });
    expect(methods).toEqual(['GET']);
    bad = false;
    await expect(service.import()).rejects.toMatchObject({ message: 'Road network data is unavailable' });
    expect(await service.status()).toMatchObject({ active: { version: '100', sha256: '1'.repeat(64) } });
    expect(methods).toEqual(['GET', 'GET', 'POST', 'GET']);
  });
  it('logs only a safe provider failure category without exposing response secrets', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const service = new CloudinaryRoadNetworkService(config, mock((_url, init) => init?.method === 'POST'
        ? json({ error: { message: 'Invalid signature mock-secret' } }, 401) : json({}, 404)), packageLoader);
      await expect(service.import()).rejects.toMatchObject({ code: 'ROAD_NETWORK_UNAVAILABLE' });
      expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'road_network_provider_failure', stage: 'upload', reason: 'authentication', status: 401 }));
      expect(JSON.stringify(warn.mock.calls)).not.toContain('mock-secret');
    } finally { warn.mockRestore(); }
  });
  it('rejects unexpected CDN host and mismatched upload version', async () => {
    const service = new CloudinaryRoadNetworkService(config, mock(() => json({ ...resource(), secure_url: 'https://example.com/file' })), packageLoader);
    await expect(service.status()).rejects.toMatchObject({ code: 'ROAD_NETWORK_UNAVAILABLE' });
    let calls = 0;
    const mismatch = new CloudinaryRoadNetworkService(config, mock(() => ++calls === 1 ? json({}, 404) : calls === 2 ? json(resource()) : json(resource(prepared.sha256, 124))), packageLoader);
    await expect(mismatch.import()).rejects.toMatchObject({ code: 'ROAD_NETWORK_UNAVAILABLE' });
  });
  it('enforces admin authorization, fixed region and per-admin POST bound in Fastify', async () => {
    let imports = 0;
    const repository = new MemoryIdentityRepository();
    const app = await buildApp({config: loadConfig({ JWT_SECRET: 'road-network-test-secret-long-enough', DATABASE_URL: 'postgres://unused', NODE_ENV: 'test' }), repository, logger: false,
      roadNetworkService: { status: async () => ({ available: true, active: null, prepared, attribution: 'test' }), import: async () => { imports++; return { available: true, active: null, prepared, attribution: 'test' }; } } });
    try {
      const make = async (role: 'ADMIN' | 'COMMUTER', email: string) => {
        let user = await repository.createUser({ email, role: 'COMMUTER', passwordHash: 'unused', displayName: role, emailVerifiedAt: new Date() });
        if (role === 'ADMIN') user = await repository.addRole(user.id, role);
        return { authorization: `Bearer ${app.jwt.sign({ sub: user.id, roles: user.roles, ver: user.credentialsVersion, type: 'access' })}` };
      };
      const admin = await make('ADMIN', 'admin@example.com'); const commuter = await make('COMMUTER', 'commuter@example.com');
      const second = await make('ADMIN', 'other@example.com');
      const url = '/api/admin/road-network';
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ url, headers: commuter })).statusCode).toBe(403);
      expect((await app.inject({ url, headers: admin })).statusCode).toBe(200);
      const post = (headers: Record<string,string>, region = 'cebu') => app.inject({ url: `${url}/import`, method: 'POST', headers, payload: { region } });
      expect((await post(commuter)).statusCode).toBe(403);
      expect((await post(admin, 'wrong')).statusCode).toBe(400);
      expect((await post(admin)).statusCode).toBe(200);
      expect((await post(admin)).statusCode).toBe(200);
      expect((await post(admin)).statusCode).toBe(429);
      expect((await post(second)).statusCode).toBe(200);
      expect(imports).toBe(3);
    } finally { await app.close(); }
  });
});
