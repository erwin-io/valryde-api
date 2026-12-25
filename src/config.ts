import 'dotenv/config';
import { roadNetworkConfig, type CloudinaryConfig } from './services/road-network-service.js';
import { trackingGatewayReadConfig, type TrackingGatewayReadConfig } from './tracking/gateway-live-reader.js';

export type Environment = 'development' | 'test' | 'production';

export interface AppConfig {
  environment: Environment;
  host: string;
  port: number;
  logLevel: string;
  corsOrigins: string[];
  databaseUrl: string;
  databaseSsl: boolean;
  databaseSchema: string;
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlDays: number;
  authChallengeTtlMinutes: number;
  authResendCooldownSeconds: number;
  googleClientIds: string[];
  /** Explicit public signing certificate allowlist for the Commuter Android app. Empty disables association. */
  commuterAndroidSigningSha256?: string[];
  /** Explicit operator activation only after assetlinks and physical dispatch verification. */
  commuterNativeEmailLinks?: boolean;
  email: EmailConfig;
  /** Absent means place search is disabled. */
  geocoder?: GeocoderConfig;
  trackingGatewayRead?: TrackingGatewayReadConfig | undefined;
  cloudinary?: CloudinaryConfig | undefined;
}

export type GeocoderConfig = { provider: 'disabled' } | { provider: 'photon'; photonBaseUrl: string };

export type EmailConfig =
  | { deliveryMode: 'disabled' }
  | {
      deliveryMode: 'smtp';
      from: string;
      verificationOrigin: string;
      passwordResetOrigin: string;
      emailChangeOrigin: string;
      smtp: {
        host: string;
        port: number;
        secure: boolean;
        requireTLS: boolean;
        user?: string;
        password?: string;
      };
    };

function integer(name: string, value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

// Exact origins only: wildcards, paths and trailing slashes are rejected.
function corsOrigins(value: string | undefined): string[] {
  const origins = (value ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
  for (const origin of origins) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(origin);
    } catch {
      parsed = undefined;
    }
    // Capacitor iOS uses this exact app origin; URL.origin is null for custom schemes.
    if (origin !== 'capacitor://localhost' && (parsed === undefined || parsed.origin !== origin)) {
      throw new Error(`CORS_ORIGINS entry is not an exact origin: ${origin}`);
    }
  }
  return origins;
}

function environment(value: string | undefined): Environment {
  if (value === undefined) return 'development';
  if (value === 'development' || value === 'test' || value === 'production') return value;
  throw new Error('NODE_ENV must be development, test, or production');
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const jwtSecret = source.JWT_SECRET ?? '';
  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must contain at least 32 characters');
  }

  const databaseUrl = source.DATABASE_URL ?? '';
  if (databaseUrl.length === 0) throw new Error('DATABASE_URL is required');

  const databaseSchema = source.DATABASE_SCHEMA ?? 'dbo';
  if (!/^[a-z_][a-z0-9_]*$/.test(databaseSchema)) {
    throw new Error('DATABASE_SCHEMA must be a lowercase PostgreSQL identifier');
  }

  const signers = commuterAndroidSigningSha256(source.COMMUTER_ANDROID_SIGNING_SHA256);
  const nativeLinks = source.COMMUTER_NATIVE_EMAIL_LINKS ?? 'false';
  if (nativeLinks !== 'true' && nativeLinks !== 'false') {
    throw new Error('COMMUTER_NATIVE_EMAIL_LINKS must be true or false');
  }
  const email = emailConfig(source, environment(source.NODE_ENV));
  if (nativeLinks === 'true' && (signers.length === 0 || email.deliveryMode !== 'smtp')) {
    throw new Error('COMMUTER_NATIVE_EMAIL_LINKS requires an explicit Android certificate allowlist and SMTP');
  }

  return {
    environment: environment(source.NODE_ENV),
    host: source.HOST ?? '127.0.0.1',
    port: integer('PORT', source.PORT, 3000),
    logLevel: source.LOG_LEVEL ?? 'info',
    corsOrigins: corsOrigins(source.CORS_ORIGINS),
    databaseUrl,
    databaseSsl: source.DATABASE_SSL === 'true',
    databaseSchema,
    jwtSecret,
    jwtIssuer: source.JWT_ISSUER ?? 'valryde-api',
    jwtAudience: source.JWT_AUDIENCE ?? 'valryde-clients',
    accessTokenTtlSeconds: integer(
      'ACCESS_TOKEN_TTL_SECONDS',
      source.ACCESS_TOKEN_TTL_SECONDS,
      900,
    ),
    refreshTokenTtlDays: integer('REFRESH_TOKEN_TTL_DAYS', source.REFRESH_TOKEN_TTL_DAYS, 30),
    authChallengeTtlMinutes: integer(
      'AUTH_CHALLENGE_TTL_MINUTES',
      source.AUTH_CHALLENGE_TTL_MINUTES,
      30,
    ),
    authResendCooldownSeconds: integer(
      'AUTH_RESEND_COOLDOWN_SECONDS',
      source.AUTH_RESEND_COOLDOWN_SECONDS,
      60,
    ),
    googleClientIds: (source.GOOGLE_CLIENT_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
    commuterAndroidSigningSha256: signers,
    commuterNativeEmailLinks: nativeLinks === 'true',
    email,
    geocoder: geocoderConfig(source, environment(source.NODE_ENV)),
    trackingGatewayRead: trackingGatewayReadConfig(source, environment(source.NODE_ENV)),
    cloudinary: roadNetworkConfig(source),
  };
}

/** Accept only exact SHA-256 hex digests, either colon separated or contiguous. */
function commuterAndroidSigningSha256(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  const entries = value.split(',').map((entry) => entry.trim());
  if (entries.length > 10 || entries.some((entry) =>
    !/^(?:[0-9a-fA-F]{64}|(?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2})$/.test(entry),
  )) throw new Error('COMMUTER_ANDROID_SIGNING_SHA256 must be a comma-separated allowlist of 1-10 exact SHA-256 certificate digests');
  return [...new Set(entries.map((entry) => entry.replaceAll(':', '').toUpperCase().match(/../g)!.join(':')))];
}

// The live provider stays off until the owner approves its terms and usage (G6-D4).
function geocoderConfig(source: NodeJS.ProcessEnv, env: Environment): GeocoderConfig {
  const bias = source.GEOCODER_COUNTRY_BIAS ?? 'ph';
  if (bias !== 'ph') throw new Error('GEOCODER_COUNTRY_BIAS must be ph');
  const provider = source.GEOCODER_PROVIDER ?? 'disabled';
  if (provider === 'disabled') return { provider: 'disabled' };
  if (provider !== 'photon') throw new Error('GEOCODER_PROVIDER must be disabled or photon');
  const baseUrl = source.PHOTON_BASE_URL?.trim();
  if (!baseUrl) throw new Error('PHOTON_BASE_URL is required when GEOCODER_PROVIDER=photon');
  return { provider: 'photon', photonBaseUrl: webUrl(baseUrl, 'PHOTON_BASE_URL', env) };
}

function emailConfig(source: NodeJS.ProcessEnv, env: Environment): EmailConfig {
  // The explicit disabled override keeps seeding and CI from sending mail.
  const mode = source.EMAIL_DELIVERY_MODE;
  if (mode === 'disabled') return { deliveryMode: 'disabled' };
  if (mode !== undefined && mode !== 'smtp') throw new Error('EMAIL_DELIVERY_MODE must be disabled or smtp');
  const configured = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM']
    .some((key) => Boolean(source[key]?.trim()));
  if (mode === undefined && !configured) return { deliveryMode: 'disabled' };

  const host = required(source, 'SMTP_HOST');
  const port = integer('SMTP_PORT', source.SMTP_PORT, 587);
  if (port > 65535) throw new Error('SMTP_PORT must be at most 65535');
  const secure = port === 465;
  const localMailpit = env !== 'production' && port === 1025
    && ['127.0.0.1', 'localhost', '::1'].includes(host.toLowerCase());
  const user = source.SMTP_USER?.trim() || undefined;
  const password = source.SMTP_PASS || undefined;
  if ((user === undefined) !== (password === undefined)) {
    throw new Error('SMTP_USER and SMTP_PASS must either both be set or both be omitted');
  }
  if (!localMailpit && user === undefined) {
    throw new Error('SMTP_USER and SMTP_PASS are required for authenticated SMTP');
  }

  return {
    deliveryMode: 'smtp',
    from: required(source, 'SMTP_FROM'),
    verificationOrigin: webUrl(required(source, 'APP_VERIFICATION_URL'), 'APP_VERIFICATION_URL', env),
    passwordResetOrigin: webUrl(required(source, 'APP_PASSWORD_RESET_URL'), 'APP_PASSWORD_RESET_URL', env),
    emailChangeOrigin: webUrl(required(source, 'APP_EMAIL_CHANGE_URL'), 'APP_EMAIL_CHANGE_URL', env),
    smtp: {
      host,
      port,
      secure,
      requireTLS: !secure && !localMailpit,
      ...(user === undefined ? {} : { user, password: password as string }),
    },
  };
}

function required(source: NodeJS.ProcessEnv, name: string): string {
  const value = source[name]?.trim();
  if (!value) throw new Error(`${name} is required when SMTP is configured`);
  return value;
}

// Emailed links carry a one-time token and provider calls carry user queries, so production URLs must be HTTPS and never embed credentials.
function webUrl(value: string, name: string, env: Environment): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must use http or https`);
  }
  if (env === 'production' && url.protocol !== 'https:') {
    throw new Error(`${name} must use https in production`);
  }
  if (url.username || url.password) {
    throw new Error(`${name} must not contain credentials`);
  }
  return url.toString();
}
