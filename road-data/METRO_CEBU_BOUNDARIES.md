# Metro Cebu administrative polygons — MVP 74

The route explorer uses a fixed, read-only polygon catalogue for the nine approved
cities and municipalities. This is **separate from the OSM road routing graph**.
The December 23 OSM source did not have all nine municipal boundaries, so using
that source alone would fail closed for several valid areas. The boundary source
is the consistent administrative level 3 dataset described below.

## Attribution and source

- Source: National Mapping and Resource Information Authority (NAMRIA), Philippine
  Statistics Authority (PSA), OCHA Philippines, via [geoBoundaries](https://www.geoboundaries.org/).
- Dataset: geoBoundaries PHL ADM3, ID `PHL-ADM3-30758251`, reference year **2020**,
  build date 2026-11-02. [Published metadata](https://www.geoboundaries.org/api/current/gbOpen/PHL/ADM3/).
- [Original dataset](https://data.humdata.org/dataset/philippines-administrative-levels-0-to-3).
- [Pinned GeoJSON](https://www.geoboundaries.org/data/snapshots/1c423398df24ddf6e730b116567d2181c9782778d0459c3f3b76ca2f9f12b6bc/gbOpen/PHL/ADM3/geoBoundaries-PHL-ADM3.geojson).
- Original dataset license: [CC BY 3.0 IGO](https://creativecommons.org/licenses/by/3.0/igo/).
  The extracted polygons retain that license, independent of the API code license.
  The source names, license and modification acknowledgment are also returned in
  the cities response for visible client attribution. No institutional endorsement.
- Citation: Runfola et al. (2020), geoBoundaries: A global database of political
  administrative boundaries. PLOS ONE 15(4), e0231866.
  https://doi.org/10.1371/journal.pone.0231866

Current PSGC geographic codes verified in the PSA [Cebu province listing](https://psa.gov.ph/classification/psgc/citimuni/0702200000)
and [Central Visayas city listing](https://psa.gov.ph/classification/psgc/cities/0700000000?vcode=124).
These are manually matched identities, not the source shape IDs.

| Slug | Source shape ID | PSGC |
|---|---|---|
| cebu-city | 30758251B44889135236977 | 0730600000 |
| mandaue | 30758251B92617172480237 | 0731300000 |
| lapu-lapu | 30758251B79263204396093 | 0731100000 |
| talisay | 30758251B71097287635299 | 0702250000 |
| minglanilla | 30758251B22390909973267 | 0702232000 |
| consolacion | 30758251B64510927807876 | 0702219000 |
| liloan | 30758251B78513601653277 | 0702227000 |
| cordova | 30758251B86533440533220 | 0702220000 |
| naga | 30758251B29828848489028 | 0702234000 |

## Reproduction and limitations

Generate `src/data/metro-cebu-boundaries.json` using
`python road-data/tools/build-metro-cebu-boundaries.py source.geojson src/data/metro-cebu-boundaries.json`
with Shapely 2.x. The utility validates fixed IDs, names, WGS84 bounds and polygon
validity, then simplifies topology-preservingly with a conservative measured
distance/area check (or retains the original if simplification fails).
Measured compact output: about 331 KiB, max measured Hausdorff displacement
3.991 m and area delta less than 0.005% for these nine polygons. Data has
reference-year limitations and is not a legal cadastral or surveying authority.
The conservative city map-fit bounds derive from the compact polygons; filtering
uses the polygon itself, not its bounding box or a radius. A route can appear in
multiple municipalities when its direction geometry intersects them. There is
no live upstream data call, paid provider, new dependency or database migration.

## Public contract

- `GET /api/transit-routes/cities` returns the nine `id,name,bounds` options and
  source attribution. Bounds are [west,south,east,north] in WGS84 degrees.
- `GET /api/transit-routes/explore` accepts optional `mode=all|nearby|city|viewport`,
  `q` (literal case-insensitive text search; exact code first), `page` (1–1000),
  and `pageSize` (1–50; default 20).
- Nearby requires `lat,lng` and optionally `radiusM` (100–5000, default 1000).
  The result's `distanceM` is straight-line distance to the nearest matching
  active direction geometry, not walking distance nor vehicle proximity.
- City requires supported `cityId`; viewport requires `west,south,east,north`
  within Philippine bounds, each positive span at most 2 degrees. Mixed spatial
  parameters are rejected.
- Each item is a route summary (id, routeCode, publicName, description, routeColorHex,
  active direction summaries, distanceM or null). Unique route IDs, stable order,
  one-statement pagination with total count even on an empty page.
- Active official routes are included even without a live jeepney. The existing
  authenticated tracking contract, direct-discovery endpoint, place provider,
  and full route detail endpoint are unchanged. Location query values are not
  written to persistent storage or Fastify request logs. Request rate is
  bounded at 30/minute per IP.
