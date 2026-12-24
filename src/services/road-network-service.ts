import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError } from '../lib/api-error.js';
import { preparedManifest, preparedChunks } from '../road-data/cebu/index.js';

const publicId = 'valryde/road-network/cebu-current.json';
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
type ProviderStage = 'read' | 'upload' | 'verify';
function providerFailure(stage: ProviderStage, reason: string, status?: number): ApiError {
  // Never log provider payloads: they can contain signed parameters, IDs or credentials.
  console.warn(JSON.stringify({ event: 'road_network_provider_failure', stage, reason, ...(status === undefined ? {} : { status }) }));
  return unavailable();
}
function providerReason(value: unknown, status: number): string {
  const message = record(record(value)?.error)?.message;
  const text = typeof message === 'string' ? message.toLowerCase() : '';
  if (/signature|api key|api secret|credential|authentication/.test(text) || status === 401) return 'authentication';
  if (/maximum|file size|too large|size limit|quota|storage limit/.test(text) || status === 413) return 'size_or_quota';
  if (/format|extension|file type|filename/.test(text)) return 'file_format';
  if (/permission|not allowed|forbidden|access denied|disabled/.test(text) || status === 403) return 'permission_or_policy';
  if (/preset/.test(text)) return 'upload_preset';
  if (/context|metadata/.test(text)) return 'metadata';
  if (/public.id|folder/.test(text)) return 'asset_identity';
  if (status === 429) return 'rate_limit';
  return 'provider_rejected';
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

// Cloudinary blocks .bin files by default. Use an actual JSON envelope, not a renamed binary.
export function encodeRoadNetworkAsset(source: Package): Package {
  const data = Buffer.from(JSON.stringify({ format: 'valryde-road-package-v1', encoding: 'gzip-base64', data: source.data.toString('base64') }), 'utf8');
  if (data.length > maxBytes) throw unavailable();
  return { data, metadata: { ...source.metadata, bytes: data.length, sha256: digest(data) } };
}

export class CloudinaryRoadNetworkService implements RoadNetworkService {
  private packagePromise?: Promise<Package | null>;
  private currentImport: Promise<RoadNetworkStatus> | undefined;
  constructor(private readonly config?: CloudinaryConfig, private readonly request: typeof fetch = fetch,
    private readonly loader: () => Promise<Package | null> = loadRoadNetworkPackage) {}
  private package() { return this.packagePromise ??= this.loader().then(source => source ? encodeRoadNetworkAsset(source) : null); }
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
      invalidate: 'true', overwrite: 'true', public_id: publicId,
    };
    const form = new FormData();
    for (const [key, value] of Object.entries(params)) form.set(key, value);
    form.set('file', new Blob([Uint8Array.from(prepared.data)], { type: 'application/json' }), 'cebu-current.json');
    const uploaded = await this.call(`${this.base(config)}/raw/upload`, { method: 'POST', headers: this.auth(config), body: form }, 60_000, 'upload');
    const result = record(await this.json(uploaded, 'upload'));
    const version = this.deliveryVersion(config, result, 'upload');
    if (result?.bytes !== prepared.metadata.bytes) throw providerFailure('verify', 'byte_count_mismatch');
    const active = await this.readActive(config, 'verify');
    if (!active || active.version !== version || active.sha256 !== prepared.metadata.sha256 || active.bytes !== prepared.metadata.bytes || active.sourceDate !== prepared.metadata.sourceDate) throw providerFailure('verify', 'active_version_mismatch');
    return { available: true, active, prepared: prepared.metadata, attribution };
  }
  private base(config: CloudinaryConfig) { return `https://api.cloudinary.com/v1_1/${config.cloudName}`; }
  private auth(config: CloudinaryConfig) { return { Authorization: `Basic ${Buffer.from(`${config.apiKey}:${config.apiSecret}`).toString('base64')}` }; }
  private async call(url: string, init: RequestInit, timeout: number, stage: ProviderStage): Promise<Response> {
    try { return await this.request(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeout) }); } catch { throw providerFailure(stage, 'transport_error'); }
  }
  private async json(response: Response, stage: ProviderStage): Promise<unknown> {
    let value: unknown;
    try { value = await response.json(); } catch { throw providerFailure(stage, 'non_json_response', response.status); }
    if (!response.ok) throw providerFailure(stage, providerReason(value, response.status), response.status);
    return value;
  }
  private deliveryVersion(config: CloudinaryConfig, value: Record<string, unknown> | undefined, stage: ProviderStage): string {
    const version = value?.version;
    if (value?.public_id !== publicId || value.resource_type !== 'raw' || value.type !== 'upload'
      || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1
      || value.secure_url !== `https://res.cloudinary.com/${config.cloudName}/raw/upload/v${version}/${publicId}`) throw providerFailure(stage, 'asset_identity_mismatch');
    return String(version);
  }
  private async readActive(config: CloudinaryConfig, stage: ProviderStage = 'read'): Promise<ActiveRoadNetwork | null> {
    const response = await this.call(`${this.base(config)}/resources/raw/upload/${encodeURIComponent(publicId)}?context=true`, {
      headers: this.auth(config),
    }, 10_000, stage);
    if (response.status === 404) return null;
    const value = record(await this.json(response, stage));
    const version = this.deliveryVersion(config, value, stage);
    const context = record(record(value?.context)?.custom);
    const info = metadata({ ...context, bytes: value?.bytes });
    if (!info) throw providerFailure(stage, 'missing_or_invalid_context');
    return { ...info, version, url: String(value?.secure_url) };
  }
}
