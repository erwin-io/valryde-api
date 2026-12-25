import boundaries from './metro-cebu-boundaries.json' with { type: 'json' };

export interface ExplorerCity {
  id: string;
  name: string;
  psgc: string;
  sourceShapeId: string;
  bounds: [number, number, number, number];
  boundaryGeoJson: string;
}

export const explorerCities: readonly ExplorerCity[] = boundaries.map((entry) => ({
  ...entry,
  bounds: [entry.bounds[0]!, entry.bounds[1]!, entry.bounds[2]!, entry.bounds[3]!],
}));

export const explorerCitySource = {
  name: 'geoBoundaries PHL ADM3 (NAMRIA, PSA, OCHA Philippines)',
  date: '2020',
  attribution: '2020 administrative boundaries: NAMRIA, PSA and OCHA Philippines via geoBoundaries (https://www.geoboundaries.org/); extracted and simplified for VALRYDE.',
  license: 'CC BY 3.0 IGO (https://creativecommons.org/licenses/by/3.0/igo/)',
};
