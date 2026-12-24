# Cebu shared road-network POC

This directory embeds one prepared, immutable source snapshot for the POC import action. Source: [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), the public [Geofabrik Philippines extract](https://download.geofabrik.de/asia/philippines/) dated 2026-12-23. The road-network dataset is offered under the Open Database License (ODbL 1.0). It contains mapped public road data only, not VALRYDE users, live GPS fixes or authoritative route assignments.

Coverage: Cebu Province administrative relation 1506936 plus Cebu City (12455830), Mandaue (12165003) and Lapu-Lapu (12163916) with approximately 500 m boundary padding for connected-road geometry. Actual data is 537,437 referenced nodes, 71,708 road ways, 552,763 segments and 632 mapped turn-restriction relations; compressed package 7,336,459 bytes. Browser routing treats unsupported restrictions and ambiguous road connections conservatively. OSM mapping is not guaranteed complete or current for temporary closures or traffic.

The chunks are individually base64-encoded portions of one gzip JSON package; manifest records exact ordered parts, source date, bytes and SHA-256. A validated package is uploaded by the Admin-only import API to the dedicated Cloudinary raw asset. No real credentials belong here; the active shared source is Cloudinary, not this repository. The source date is visible in the Admin. Re-import activates this prepared snapshot and is idempotent. The POC does not download/rebuild the large national extract inside a Vercel function. A future refresh job can prepare and replace the source snapshot separately.

## Reproduce the source snapshot (offline preparation)

Using Osmium and Python 3 with pyosmium and Shapely, retrieve the public dated Philippines PBF, extract full boundary relations, union the polygons, extract the region with a 0.0045 degree buffer and complete ways, then filter motor-road highway classes and restriction relations. Run `tools/build-cebu-package.py` from a separate cloud workspace with the road-only PBF and union coverage GeoJSON, producing the ordered source chunks and manifest. The API validates the manifest on loading it.

Keep the original large national PBF outside all application repositories; only the compressed road-network source chunks enter this POC build. Future refresh automation is separate.
