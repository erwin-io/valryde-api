import { transitRouteProposalRoutes } from './routes/transit-route-proposal-routes.js';
import { TransitRouteProposalService } from './services/transit-route-proposal-service.js';
import { routeChangeRequestRoutes } from './routes/route-change-request-routes.js';
import { RouteAssignmentService } from './services/route-assignment-service.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import argon2 from 'argon2';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import sensible from '@fastify/sensible';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify from 'fastify';
import type { FastifyError } from 'fastify';
import type pg from 'pg';

import { configureAdminTrackingHistory } from './tracking/tracking-history-service.js';
import type { ReadPrivateLive } from './tracking/adaptive-mobile-projection.js';
import { createGatewayLiveReader } from './tracking/gateway-live-reader.js';
import { loadConfig, type AppConfig } from './config.js';
import { createPool } from './db/pool.js';
import { ApiError } from './lib/api-error.js';
import { randomToken } from './lib/crypto.js';
import { AUTH_CALLBACK_PATHS } from './lib/auth-email-links.js';
import { registerAuthEmailCallbacks } from './routes/auth-email-callbacks.js';
import { OpenApiTags, openApiTagDefinitions } from './openapi.js';
import { authorizationPlugin } from './plugins/authorization.js';
import type { IdentityRepository } from './repositories/identity-repository.js';
import { PgIdentityRepository } from './repositories/pg-identity-repository.js';
import { adminRoadNetworkRoutes } from './routes/admin-road-network-routes.js';
import { CloudinaryRoadNetworkService, type RoadNetworkService } from './services/road-network-service.js';
import { adminUserRoutes } from './routes/admin-user-routes.js';
import { adminComponentHealthRoutes } from './routes/admin-component-health-routes.js';
import { adminGeofenceRoutes } from './routes/admin-geofence-routes.js';
import { adminTrackingHistoryRoutes } from './routes/admin-tracking-history-routes.js';
import { adminTrackingRoutes } from './routes/admin-tracking-routes.js';
import { mobileTrackingRoutes } from './routes/mobile-tracking-routes.js';
import { adminOperatorRoutes } from './routes/admin-operator-routes.js';
import { authRoutes } from './routes/auth-routes.js';
import { fleetRoutes } from './routes/fleet-routes.js';
import { placeRoutes } from './routes/place-routes.js';
import { transitRoutes } from './routes/transit-routes.js';
import { operatingPlanRoutes } from './routes/operating-plan-routes.js';
import { OperatingPlanService } from './services/operating-plan-service.js';
import { transitExplorerRoutes } from './routes/transit-explorer-routes.js';
import { vehicleWorkflowRoutes } from './routes/vehicle-workflow-routes.js';
import { AdminGeofenceService } from './services/admin-geofence-service.js';
import { AuthService } from './services/auth-service.js';
import { SmtpEmailService } from './services/email-service.js';
import { FleetService } from './services/fleet-service.js';
import {
  DisabledGeocoderService,
  PhotonGeocoderService,
  type GeocoderService,
} from './services/geocoder-service.js';
import { TransitService } from './services/transit-service.js';
import { TransitExplorerService } from './services/transit-explorer-service.js';
import { VehicleWorkflowService } from './services/vehicle-workflow-service.js';
import {
  GoogleAuthLibraryIdentityService,
  type GoogleIdentityService,
} from './services/google-identity-service.js';
import {
  DisabledNotificationService,
  EmailNotificationService,
  type NotificationService,
} from './services/notification-service.js';

export interface BuildAppOptions {
  config: AppConfig;
  repository?: IdentityRepository;
  notificationService?: NotificationService;
  googleIdentityService?: GoogleIdentityService;
  geocoderService?: GeocoderService;
  roadNetworkService?: RoadNetworkService;
  logger?: boolean;
  /** Inject only after adaptive reader/writer parity; default SQL remains authoritative. */
  readLiveTracking?: ReadPrivateLive;
}

// Location queries and native callback challenges must never appear in Fastify request logs.
const nativeCallbackPaths = Object.values(AUTH_CALLBACK_PATHS);
const privateQueryPaths = new Set(['/api/places/search', '/api/places/reverse', '/api/transit-routes/discover', '/api/transit-routes/explore', ...nativeCallbackPaths]);

export function requestLogSerializer(request: {
  method: string;
  url: string;
  hostname: string;
  ip: string;
}) {
  const path = request.url.split('?', 1)[0] ?? '';
  return {
    method: request.method,
    url: privateQueryPaths.has(path) ? path : request.url,
    hostname: request.hostname,
    remoteAddress: request.ip,
  };
}

export async function buildApp(options: BuildAppOptions) {
  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            level: options.config.logLevel,
            serializers: { req: requestLogSerializer },
            redact: {
              paths: [
                'req.headers.authorization',
                'req.headers.cookie',
                'req.body.password',
                'req.body.currentPassword',
                'req.body.newPassword',
                'req.body.refreshToken',
                'req.body.idToken',
                'req.body.token',
              ],
              censor: '[REDACTED]',
            },
          },
    trustProxy: options.config.environment === 'production',
  });

  let pool: pg.Pool | undefined;
  const repository =
    options.repository ??
    (() => {
      pool = createPool(options.config);
      return new PgIdentityRepository(pool);
    })();

  await app.register(sensible);
  await app.register(helmet);
  await app.register(cors, {
    origin: options.config.corsOrigins.length === 0 ? false : options.config.corsOrigins,
    credentials: false,
  });
  await app.register(rateLimit, { max: 100, timeWindow: '1 minute' });
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Valryde API',
        description: 'Valryde public jeepney tracking and fleet-management API',
        version: '0.1.0',
      },
      servers: [{ url: '/api' }],
      tags: openApiTagDefinitions,
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/documentation' });
  await app.register(jwt, {
    secret: options.config.jwtSecret,
    sign: {
      iss: options.config.jwtIssuer,
      aud: options.config.jwtAudience,
      expiresIn: options.config.accessTokenTtlSeconds,
    },
    verify: { allowedIss: options.config.jwtIssuer, allowedAud: options.config.jwtAudience },
  });
  await app.register(authorizationPlugin, { repository });

  const dummyPasswordHash = await argon2.hash(randomToken(), { type: argon2.argon2id });
  const authService = new AuthService(
    repository,
    options.config,
    options.notificationService ?? notificationService(options.config),
    options.googleIdentityService ??
      new GoogleAuthLibraryIdentityService(options.config.googleClientIds),
    (claims) => app.jwt.sign(claims),
    dummyPasswordHash,
  );

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          requestId: request.id,
          ...(error.details === undefined ? {} : { details: error.details }),
        },
      });
    }
    if (error.validation !== undefined) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          requestId: request.id,
          details: error.validation,
        },
      });
    }
    // Framework client errors (rate limit, malformed or oversized body) keep their 4xx status.
    if (error.statusCode === 429) {
      return reply.code(429).send({
        error: { code: 'RATE_LIMITED', message: 'Too many requests', requestId: request.id },
      });
    }
    if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({
        error: { code: 'VALIDATION_ERROR', message: 'Request is malformed', requestId: request.id },
      });
    }
    request.log.error({ err: error }, 'Unhandled request error');
    return reply.code(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
        requestId: request.id,
      },
    });
  });

  // Public, exact Digital Asset Links metadata only, not a mobile web application.
  app.get('/.well-known/assetlinks.json', { schema: { hide: true } }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const fingerprints = options.config.commuterAndroidSigningSha256 ?? [];
    if (fingerprints.length === 0) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    }
    return [{
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.valryde.commuter',
        sha256_cert_fingerprints: fingerprints,
      },
    }];
  });

  // Lightweight same-origin email callbacks; only explicit POST consumes a challenge.
  registerAuthEmailCallbacks(app);

  app.get('/api/health', {
    schema: {
      tags: [OpenApiTags.system],
      operationId: 'getHealth',
      summary: 'Check API and database health',
      description:
        'Public readiness check. Returns 503 when the application database cannot be reached.',
      response: {
        200: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['ok'] },
            database: { type: 'string', enum: ['ok', 'injected'] },
          },
          required: ['status', 'database'],
          examples: [{ status: 'ok', database: 'ok' }],
        },
        503: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['degraded'] },
            database: { type: 'string', enum: ['unavailable'] },
          },
          required: ['status', 'database'],
          examples: [{ status: 'degraded', database: 'unavailable' }],
        },
      },
    },
  }, async (_request, reply) => {
    if (pool === undefined) return { status: 'ok', database: 'injected' };
    try {
      await pool.query('SELECT 1');
      return { status: 'ok', database: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'degraded', database: 'unavailable' });
    }
  });

  await app.register(authRoutes, { prefix: '/api/auth', authService, repository });
  await app.register(adminRoadNetworkRoutes, { prefix: '/api/admin/road-network', service: options.roadNetworkService ?? new CloudinaryRoadNetworkService(options.config.cloudinary) });
  await app.register(adminUserRoutes, { prefix: '/api/admin/users', repository });
  await app.register(adminOperatorRoutes, { prefix: '/api/admin/operators', repository, authService });
  await app.register(placeRoutes, {
    prefix: '/api',
    geocoderService: options.geocoderService ?? geocoderService(options.config),
  });
  const readLiveTracking = options.readLiveTracking ?? (options.config.trackingGatewayRead === undefined
    ? undefined : createGatewayLiveReader(options.config.trackingGatewayRead));
  if (pool !== undefined) {
    await app.register(adminComponentHealthRoutes, { prefix: '/api/admin/system', pool });
    await app.register(adminGeofenceRoutes, { prefix: '/api', service: new AdminGeofenceService(pool) });
    await app.register(adminTrackingHistoryRoutes, { prefix: '/api', service: configureAdminTrackingHistory(pool) });
    await app.register(adminTrackingRoutes, { prefix: '/api/admin/tracking', pool,
      ...(readLiveTracking === undefined ? {} : { readLive: readLiveTracking }),
    });
    await app.register(mobileTrackingRoutes, { prefix: '/api/tracking', pool,
      ...(readLiveTracking === undefined ? {} : { readLive: readLiveTracking }),
    });
    await app.register(fleetRoutes, {
      prefix: '/api',
      fleetService: new FleetService(pool),
    });
    await app.register(transitRoutes, {
      prefix: '/api',
      transitService: new TransitService(pool),
    });
    await app.register(transitRouteProposalRoutes, { prefix: '/api', service: new TransitRouteProposalService(pool) });
    await app.register(routeChangeRequestRoutes, { prefix: '/api', service: new RouteAssignmentService(pool) });
    await app.register(operatingPlanRoutes, { prefix: '/api', service: new OperatingPlanService(pool) });
    await app.register(transitExplorerRoutes, { prefix: '/api', explorer: new TransitExplorerService(pool) });
    await app.register(vehicleWorkflowRoutes, {
      prefix: '/api',
      workflowService: new VehicleWorkflowService(pool),
    });
  }

  if (pool !== undefined) {
    app.addHook('onClose', async () => {
      await pool?.end();
    });
  }

  return app;
}

function geocoderService(config: AppConfig): GeocoderService {
  return config.geocoder?.provider === 'photon'
    ? new PhotonGeocoderService(config.geocoder.photonBaseUrl)
    : new DisabledGeocoderService();
}

function notificationService(config: AppConfig): NotificationService {
  if (config.email.deliveryMode === 'disabled') {
    return new DisabledNotificationService();
  }
  const email = new SmtpEmailService(config.email);
  return new EmailNotificationService(email, config.email);
}

// Vercel selects src/app.ts as its Fastify entry point. Keep the app factory
// available to the local server and tests, and initialize once per warm instance.
let appPromise: ReturnType<typeof buildApp> | undefined;

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  appPromise ??= (async () => {
    const app = await buildApp({ config: loadConfig() });
    await app.ready();
    return app;
  })().catch((error: unknown) => {
    appPromise = undefined;
    throw error;
  });
  const app = await appPromise;
  app.server.emit('request', req, res);
}
