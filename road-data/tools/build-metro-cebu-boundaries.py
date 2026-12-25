#!/usr/bin/env python3
"""Generate MVP #74 data from pinned geoBoundaries PHL ADM3 GeoJSON.

Offline utility, not a runtime/build dependency. Requires Shapely 2.x and the
source GeoJSON (see road-data/METRO_CEBU_BOUNDARIES.md for the pinned URL).
The source is one Feature per line. Selected IDs and names are fixed, not
inferred by name alone (multiple Filipino cities have the same name).
"""
import json
import sys
from pathlib import Path

from shapely import set_precision, to_geojson
from shapely.geometry import shape

# Source shape ID, source name, display name, current PSA PSGC geographic code.
AREAS = {
    "cebu-city": ("30758251B44889135236977", "Cebu City", "Cebu City", "0730600000"),
    "mandaue": ("30758251B92617172480237", "Mandaue City", "Mandaue City", "0731300000"),
    "lapu-lapu": ("30758251B79263204396093", "Lapu-Lapu City", "Lapu-Lapu City", "0731100000"),
    "talisay": ("30758251B71097287635299", "City of Talisay", "Talisay City", "0702250000"),
    "minglanilla": ("30758251B22390909973267", "Minglanilla", "Minglanilla", "0702232000"),
    "consolacion": ("30758251B64510927807876", "Consolacion", "Consolacion", "0702219000"),
    "liloan": ("30758251B78513601653277", "Liloan", "Liloan", "0702227000"),
    "cordova": ("30758251B86533440533220", "Cordova", "Cordova", "0702220000"),
    "naga": ("30758251B29828848489028", "City of Naga", "Naga City", "0702234000"),
}


def compact_boundary(geometry):
    # True source polygons, not guessed areas; preserve topology and holes.
    # At most 5m measured displacement and 0.01% relative area change, or
    # retain full original resolution. Coordinates are WGS84.
    simplified = geometry.simplify(0.000025, preserve_topology=True)
    for proposed in (set_precision(simplified, 0.000001), simplified, geometry):
        distance_m = proposed.hausdorff_distance(geometry) * 111320
        area_pct = abs(proposed.area / geometry.area - 1) * 100
        if (proposed.is_valid and not proposed.is_empty
                and proposed.geom_type in ("Polygon", "MultiPolygon")
                and distance_m <= 5 and area_pct <= 0.01):
            return proposed, distance_m, area_pct
    raise ValueError("No valid compact boundary")


def main():
    source, out = map(Path, sys.argv[1:3])
    found = {}
    for line in source.open():
        selected = next((slug for slug, entry in AREAS.items()
                         if entry[0] in line[:350]), None)
        if selected is None:
            continue
        shape_id, expected_name, name, psgc = AREAS[selected]
        feature = json.loads(line.rstrip().rstrip(","))
        properties = feature["properties"]
        if (properties["shapeID"] != shape_id or properties["shapeName"] != expected_name
                or properties["shapeGroup"] != "PHL" or properties["shapeType"] != "ADM3"
                or selected in found):
            raise ValueError(f"Unexpected source feature for {selected}")
        geometry = shape(feature["geometry"])
        west, south, east, north = geometry.bounds
        if (not geometry.is_valid or geometry.is_empty
                or not (123.6 <= west < east <= 124.3 and 10.1 <= south < north <= 10.6)):
            raise ValueError(f"Invalid geometry or incorrect Cebu area for {selected}")
        compact, distance_m, area_pct = compact_boundary(geometry)
        found[selected] = {
            "id": selected,
            "name": name,
            "psgc": psgc,
            "sourceShapeId": shape_id,
            "bounds": list(compact.bounds),
            "boundaryGeoJson": to_geojson(compact),
        }
        print(f"{selected:13} {shape_id} {psgc} valid, displacement {distance_m:.3f} m, area delta {area_pct:.5f}%")
    if set(found) != set(AREAS):
        raise ValueError(f"Missing Cebu areas: {set(AREAS) - set(found)}")
    output = [found[slug] for slug in AREAS]
    out.write_text(json.dumps(output, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
