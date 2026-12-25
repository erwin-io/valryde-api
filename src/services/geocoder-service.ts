import { ApiError } from '../lib/api-error.js';

export type PlaceKind = 'region' | 'city' | 'district' | 'street' | 'address' | 'place';

export interface PlaceViewport {
  kind: PlaceKind;
  /** WGS84 [west, south, east, north], if the provider supplies a usable extent. */
  bounds?: [number, number, number, number];
}

export interface Place {
  id: string;
  name: string;
  label: string;
  lat: number;
  lng: number;
  viewport?: PlaceViewport;
}

export interface GeoPoint {
  lat: number;
  lng: number;
}

/** Replaceable place-search adapter; the API never exposes a raw provider response. */
export interface GeocoderService {
  search(query: string, bias: GeoPoint, limit: number, includeViewport?: boolean): Promise<Place[]>;
  reverse(point: GeoPoint): Promise<Place | null>;
}

// Philippines envelope shared with the request validation (G6 proposal §2).
export const philippinesBounds = { minLat: 4.0, maxLat: 21.5, minLng: 116.0, maxLng: 127.0 } as const;
export const cebuCityCenter: GeoPoint = { lat: 10.3157, lng: 123.8854 };

export function insidePhilippines(lat: number, lng: number): boolean {
  return (
    lat >= philippinesBounds.minLat && lat <= philippinesBounds.maxLat &&
    lng >= philippinesBounds.minLng && lng <= philippinesBounds.maxLng
  );
}

function unavailable(): ApiError {
  return new ApiError(503, 'GEOCODER_UNAVAILABLE', 'Place search is temporarily unavailable');
}

export class DisabledGeocoderService implements GeocoderService {
  async search(): Promise<Place[]> {
    throw unavailable();
  }

  async reverse(): Promise<Place | null> {
    throw unavailable();
  }
}

interface PhotonFeature {
  geometry?: { type?: unknown; coordinates?: unknown };
  properties?: Record<string, unknown>;
}

export class PhotonGeocoderService implements GeocoderService {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 3000,
  ) {}

  async search(query: string, bias: GeoPoint, limit: number, includeViewport = false): Promise<Place[]> {
    const url = new URL('api', this.baseUrl);
    url.search = new URLSearchParams({
      q: query,
      limit: String(limit),
      lat: String(bias.lat),
      lon: String(bias.lng),
      lang: 'en',
      bbox: [
        philippinesBounds.minLng,
        philippinesBounds.minLat,
        philippinesBounds.maxLng,
        philippinesBounds.maxLat,
      ].join(','),
    }).toString();

    return this.fetchPlaces(url, limit, includeViewport);
  }

  async reverse(point: GeoPoint): Promise<Place | null> {
    const url = new URL('reverse', this.baseUrl);
    url.search = new URLSearchParams({ lat: String(point.lat), lon: String(point.lng), limit: '3', lang: 'en', radius: '0.25' }).toString();
    const places = await this.fetchPlaces(url, 3, false);
    // Do not present a distant provider representative point as the selected endpoint.
    return places.find(place => {
      const dy = (place.lat - point.lat) * 111_320;
      const dx = (place.lng - point.lng) * 111_320 * Math.cos(point.lat * Math.PI / 180);
      return Math.hypot(dx, dy) <= 250;
    }) ?? null;
  }

  private async fetchPlaces(url: URL, limit: number, includeViewport: boolean): Promise<Place[]> {
    let body: unknown;
    try {
      const response = await this.fetchImpl(url, {
        headers: { accept: 'application/json', 'user-agent': 'Valryde-API/0.1' },
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) throw unavailable();
      body = await response.json();
    } catch {
      throw unavailable();
    }

    const features = (body as { features?: unknown } | null)?.features;
    if (!Array.isArray(features)) throw unavailable();
    return features
      .map((feature) => toPlace(feature as PhotonFeature, includeViewport))
      .filter((place): place is Place => place !== null)
      .slice(0, limit);
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

// Copies only the approved public fields; provider metadata is opt-in and normalized.
function toPlace(feature: PhotonFeature, includeViewport: boolean): Place | null {
  const props = feature.properties ?? {};
  const coordinates = feature.geometry?.coordinates;
  if (feature.geometry?.type !== 'Point' || !Array.isArray(coordinates)) return null;
  const [lng, lat] = coordinates as unknown[];
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !insidePhilippines(lat, lng)) return null;
  if (text(props.countrycode)?.toUpperCase() !== 'PH') return null;

  const osmType = text(props.osm_type);
  const osmId = props.osm_id;
  if (osmType === undefined || !/^[NWR]$/.test(osmType)) return null;
  if (typeof osmId !== 'number' || !Number.isSafeInteger(osmId)) return null;

  const street = [text(props.housenumber), text(props.street)].filter(Boolean).join(' ');
  const name = text(props.name) ?? text(street);
  if (name === undefined) return null;
  const label = [name, text(street), text(props.district), text(props.city), text(props.state)]
    .filter((part, index, parts): part is string => part !== undefined && parts.indexOf(part) === index)
    .join(', ');

  const place: Place = { id: `osm:${osmType}:${osmId}`, name, label, lat, lng };
  if (includeViewport) place.viewport = viewport(props, lat, lng);
  return place;
}


function viewport(props: Record<string, unknown>, lat: number, lng: number): PlaceViewport {
  const type = text(props.type);
  const kind: PlaceKind =
    type === 'state' || type === 'county' || type === 'country' ? 'region' :
    type === 'city' || type === 'town' || type === 'village' || type === 'locality' ? 'city' :
    type === 'district' || type === 'suburb' || type === 'neighbourhood' ? 'district' :
    type === 'street' ? 'street' : type === 'house' || type === 'address' ? 'address' : 'place';
  const extent = props.extent;
  // Photon returns its envelope as [west, north, east, south], not GeoJSON bbox.
  // https://github.com/komoot/photon/discussions/708
  if (Array.isArray(extent) && extent.length === 4 &&
      extent.every((value: unknown) => typeof value === 'number' && Number.isFinite(value))) {
    const [west, north, east, south] = extent as [number, number, number, number];
    if (west < east && south < north && insidePhilippines(south, west) && insidePhilippines(north, east) &&
        lng >= west && lng <= east && lat >= south && lat <= north) {
      return { kind, bounds: [west, south, east, north] };
    }
  }
  return { kind };
}
