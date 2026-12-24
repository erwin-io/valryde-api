import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError } from '../lib/api-error.js';
import { preparedManifest, preparedChunks } from '../road-data/cebu/index.js';

const publicId = 'valryde/road-network/cebu-current.bin';
const maxBytes = 10_000_000;
const attribution = '© OpenStreetMap contributors (ODbL): https://www.openstreetmap.org/copyright';
export interface CloudinaryConfig { cloudName: string; apiKey: string; apiSecret: string }
export interface PreparedRoadNetwork { sha256: string; bytes: number; sourceDate: string; region: 'cebu' }
export interface ActiveRoadNetwork extends PreparedRoadNetwork { version: string; url: string }
export interface RoadNetworkStatus { available: boolean; active: ActiveRoadNetwork | null; prepared: PreparedRoadNetwork | null; attribution: string }
interface Package { metadata: PreparedRoadNetwork; data: Buffer }
export interface RoadNetworkService { status(): Promise<RoadNetworkStatus>; import(): Promise<RoadNetworkStatus> }

function unavailable(): ApiError {
  return new ApiError(503, 'ROAD_NETWORK_UNAVAILABLE', 'Road network data is unavailable');
}
export function roadNetworkConfig(source: NodeJS.ProcessEnv): CloudinaryConfig | undefined {
  const cloudName = source.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = source.CLOUDINARY_API_KEY?.trim();
  const apiSecret = source.CLOUDINARY_API_SECRET?.trim();
  if (!cloudName || !/^[a-zA-Z0-9_-]+$/.test(cloudName) || !apiKey || !/^\w+$/.test(apiKey) || !apiSecret) return undefined;
  return { cloudName, apiKey, apiSecret };
}
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
function metadata(value: unknown): PreparedRoadNetwork | undefined {
  const v = record(value);
  if (!v || v.region !== 'cebu' || typeof v.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(v.sha256)
    || typeof v.bytes !== 'number' || !Number.isSafeInteger(v.bytes) || v.bytes < 1 || v.bytes > maxBytes
    || typeof v.sourceDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.sourceDate)) return undefined;
  return { region: 'cebu', sha256: v.sha256, bytes: v.bytes, sourceDate: v.sourceDate };
}
export async function loadRoadNetworkPackage(directory?: string): Promise<Package | null> {
  let raw: string;
  if (directory) {
    try { raw = await readFile(join(directory, 'manifest.json'), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw unavailable(); }
  } else raw = JSON.stringify(preparedManifest);
  try {
    const manifest = record(JSON.parse(raw));
    const info = metadata(manifest);
    const chunks = manifest?.chunks;
    if (!info || !Array.isArray(chunks) || chunks.length < 1 || chunks.length > 100 || new Set(chunks).size !== chunks.length) throw unavailable();
    const buffers: Buffer[] = [];
    let total = 0;
    for (const [index,filename] of chunks.entries()) {
      if (typeof filename !== 'string' || !/^[\w-]+\.b64$/.test(filename)) throw unavailable();
      const encoded = (directory ? await readFile(join(directory, filename), 'utf8') : preparedChunks[index] ?? '').replace(/\s/g, '');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw unavailable();
      const decoded = Buffer.from(encoded, 'base64');
      if (decoded.toString('base64') !== encoded) throw unavailable();
      total += decoded.length;
      if (total > info.bytes) throw unavailable();
      buffers.push(decoded);
    }
    const data = Buffer.concat(buffers);
    if (data.length !== info.bytes || digest(data) !== info.sha256 || data[0] !== 0x1f || data[1] !== 0x8b) throw unavailable();
    return { metadata: info, data };
  } catch { throw unavailable(); }
}

export class CloudinaryRoadNetworkService implements RoadNetworkService {
  private packagePromise?: Promise<Package | null>;
  private currentImport: Promise<RoadNetworkStatus> | undefined;
  constructor(private readonly config?: CloudinaryConfig, private readonly request: typeof fetch = fetch,
    private readonly loader: () => Promise<Package | null> = loadRoadNetworkPackage) {}
  private package() { return this.packagePromise ??= this.loader(); }
  async status(): Promise<RoadNetworkStatus> {
    const prepared = (await this.package())?.metadata ?? null;
    if (!this.config) return { available: false, active: null, prepared, attribution };
    const active = await this.readActive(this.config);
    return { available: true, active, prepared, attribution };
  }
  async import(): Promise<RoadNetworkStatus> {
    // Coalesce same-process clicks; the fixed public ID and same package are idempotent across workers.
    if (this.currentImport) return this.currentImport;
    const task = this.performImport();
    this.currentImport = task;
    try { return await task; } finally { this.currentImport = undefined; }
  }
  private async performImport(): Promise<RoadNetworkStatus> {
    const config = this.config;
    if (!config) throw unavailable();
    const prepared = await this.package();
    if (!prepared) throw unavailable();
    const current = await this.readActive(config);
    if (current?.sha256 === prepared.metadata.sha256 && current.bytes === prepared.metadata.bytes && current.sourceDate === prepared.metadata.sourceDate) {
      return { available: true, active: current, prepared: prepared.metadata, attribution };
    }
    const params = {
      context: `region=cebu|sha256=${prepared.metadata.sha256}|sourceDate=${prepared.metadata.sourceDate}`,
      invalidate: 'true', overwrite: 'true', public_id: publicId, timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const signing = Object.entries(params).sort(([a], [b]) => a.localeCompare(b)).map(([k,v]) => `${k}=${v}`).join('&');
    const signature = createHash('sha256').update(signing + config.apiSecret).digest('hex');
    const form = new FormData();
    for (const [key, value] of Object.entries(params)) form.set(key, value);
    form.set('api_key', config.apiKey);
    form.set('signature', signature);
    form.set('file', new Blob([Uint8Array.from(prepared.data)], { type: 'application/octet-stream' }), 'cebu-current.bin');
    const uploaded = await this.call(`${this.base(config)}/raw/upload`, { method: 'POST', body: form }, 60_000);
    const result = record(await this.json(uploaded));
    const version = this.deliveryVersion(config, result);
    if (result?.bytes !== prepared.metadata.bytes) throw unavailable();
    const active = await this.readActive(config);
    if (!active || active.version !== version || active.sha256 !== prepared.metadata.sha256 || active.bytes !== prepared.metadata.bytes || active.sourceDate !== prepared.metadata.sourceDate) throw unavailable();
    return { available: true, active, prepared: prepared.metadata, attribution };
  }
  private base(config: CloudinaryConfig) { return `https://api.cloudinary.com/v1_1/${config.cloudName}`; }
  private async call(url: string, init: RequestInit, timeout: number): Promise<Response> {
    try { return await this.request(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeout) }); } catch { throw unavailable(); }
  }
  private async json(response: Response): Promise<unknown> {
    if (!response.ok) throw unavailable();
    try { return await response.json(); } catch { throw unavailable(); }
  }
  private deliveryVersion(config: CloudinaryConfig, value: Record<string, unknown> | undefined): string {
    const version = value?.version;
    if (value?.public_id !== publicId || value.resource_type !== 'raw' || value.type !== 'upload'
      || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1
      || value.secure_url !== `https://res.cloudinary.com/${config.cloudName}/raw/upload/v${version}/${publicId}`) throw unavailable();
    return String(version);
  }
  private async readActive(config: CloudinaryConfig): Promise<ActiveRoadNetwork | null> {
    const response = await this.call(`${this.base(config)}/resources/raw/upload/${encodeURIComponent(publicId)}?context=true`, {
      headers: { Authorization: `Basic ${Buffer.from(`${config.apiKey}:${config.apiSecret}`).toString('base64')}` },
    }, 10_000);
    if (response.status === 404) return null;
    const value = record(await this.json(response));
    const version = this.deliveryVersion(config, value);
    const context = record(record(value?.context)?.custom);
    const info = metadata({ ...context, bytes: value?.bytes });
    if (!info) throw unavailable();
    return { ...info, version, url: String(value?.secure_url) };
  }
}
