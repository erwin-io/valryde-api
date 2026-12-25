import type { FastifyPluginAsync } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type, type Static } from 'typebox';
import { explorerCities, explorerCitySource } from '../data/metro-cebu-boundaries.js';
import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import type { ExplorerScope, TransitExplorerService } from '../services/transit-explorer-service.js';

const Latitude = Type.Number({ minimum: 4, maximum: 21.5 });
const Longitude = Type.Number({ minimum: 116, maximum: 127 });
const Mode = Type.Union([Type.Literal('all'), Type.Literal('nearby'), Type.Literal('city'), Type.Literal('viewport')]);
const Query = Type.Object({
  mode: Type.Optional(Mode),
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
  page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, default: 1 })),
  pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, default: 20 })),
  lat: Type.Optional(Latitude),
  lng: Type.Optional(Longitude),
  radiusM: Type.Optional(Type.Integer({ minimum: 100, maximum: 5000 })),
  cityId: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
  west: Type.Optional(Longitude),
  south: Type.Optional(Latitude),
  east: Type.Optional(Longitude),
  north: Type.Optional(Latitude),
}, { additionalProperties: false });
const Summary = Type.Object({
  id: Type.String({ format: 'uuid' }),
  routeCode: Type.String(),
  publicName: Type.String(),
  description: Type.Union([Type.String(), Type.Null()]),
  routeColorHex: Type.String({ pattern: '^#[0-9A-Fa-f]{6}$' }),
  directions: Type.Array(Type.Object({
    id: Type.String({ format: 'uuid' }),
    directionLabel: Type.String(),
    originName: Type.String(),
    destinationName: Type.String(),
  })),
  distanceM: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
});
const CitiesResponse = Type.Object({
  cities: Type.Array(Type.Object({
    id: Type.String(),
    name: Type.String(),
    bounds: Type.Tuple([Longitude, Latitude, Longitude, Latitude]),
  })),
  source: Type.Object({
    name: Type.String(),
    date: Type.String(),
    attribution: Type.String(),
    license: Type.String(),
  }),
});

function parseScope(query: Static<typeof Query>): ExplorerScope {
  const { mode = 'all', lat, lng, radiusM, cityId, west, south, east, north } = query;
  const hasNearby = lat !== undefined || lng !== undefined || radiusM !== undefined;
  const hasCity = cityId !== undefined;
  const hasViewport = [west, south, east, north].some((value) => value !== undefined);
  const invalid = (message: string): never => { throw new ApiError(400, 'VALIDATION_ERROR', message); };
  if ((mode !== 'nearby' && hasNearby) || (mode !== 'city' && hasCity) || (mode !== 'viewport' && hasViewport)) {
    return invalid('Only the spatial parameters for the selected mode are allowed');
  }
  switch (mode) {
    case 'all': return { mode };
    case 'nearby':
      if (lat === undefined || lng === undefined) return invalid('Nearby requires lat and lng');
      return { mode, lat, lng, radiusM: radiusM ?? 1000 };
    case 'city': {
      const city = explorerCities.find((entry) => entry.id === cityId);
      if (city === undefined) return invalid('Select a supported city');
      return { mode, city };
    }
    case 'viewport':
      if (west === undefined || south === undefined || east === undefined || north === undefined) {
        return invalid('Viewport requires west, south, east and north');
      }
      if (east <= west || north <= south || east - west > 2 || north - south > 2) {
        return invalid('Viewport must have positive bounds no more than two degrees wide or high');
      }
      return { mode, west, south, east, north };
  }
}

interface Options { explorer: Pick<TransitExplorerService, 'explore'> }

export const transitExplorerRoutes: FastifyPluginAsync<Options> = async (instance, options) => {
  const fastify = instance.withTypeProvider<TypeBoxTypeProvider>();
  fastify.get('/transit-routes/explore', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: {
      tags: [OpenApiTags.transit],
      operationId: 'explorePublicTransitRoutes',
      summary: 'Explore active transit routes by catalogue, nearby point, city or map viewport',
      description: 'Public bounded paginated route summaries; no live vehicles or full route geometry. Nearby measures straight-line distance to active route geometry in metres. City uses an attributed administrative boundary, not a bounding box. No location query is persisted or written to Fastify request logs.',
      querystring: Query,
      response: {
        200: Type.Object({
          routes: Type.Array(Summary),
          pagination: Type.Object({
            page: Type.Integer({ minimum: 1 }),
            pageSize: Type.Integer({ minimum: 1 }),
            total: Type.Integer({ minimum: 0 }),
            totalPages: Type.Integer({ minimum: 0 }),
          }),
        }),
        400: ErrorSchema,
        429: ErrorSchema,
      },
    },
  }, async (request) => {
    const scope = parseScope(request.query);
    const page = request.query.page ?? 1;
    const pageSize = request.query.pageSize ?? 20;
    const result = await options.explorer.explore({
      scope, page, pageSize,
      ...(request.query.q === undefined ? {} : { q: request.query.q }),
    });
    return {
      routes: result.routes,
      pagination: { page, pageSize, total: result.total, totalPages: Math.ceil(result.total / pageSize) },
    };
  });

  fastify.get('/transit-routes/cities', {
    schema: {
      tags: [OpenApiTags.transit],
      operationId: 'listTransitExplorerCities',
      summary: 'List supported Metro Cebu administrative areas',
      description: 'Public fixed city/municipality selections and their map-fit bounds, with boundary source attribution. Bounds are for displaying the map only; route filtering uses the source polygon.',
      response: { 200: CitiesResponse },
    },
  }, async (_request, reply) => {
    reply.header('Cache-Control', 'public, max-age=3600');
    return {
      cities: explorerCities.map(({ id, name, bounds }) => ({ id, name, bounds })),
      source: explorerCitySource,
    };
  });
};
