import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

type Coordinate = readonly [lon: number, lat: number];
const radians = (degrees: number) => degrees * Math.PI / 180;
function meters(a: Coordinate, b: Coordinate): number {
  const dLat = radians(b[1] - a[1]);
  const dLon = radians(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a[1])) * Math.cos(radians(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(Math.min(1, h)));
}
function heading(a: Coordinate, b: Coordinate): number {
  const x = Math.sin(radians(b[0] - a[0])) * Math.cos(radians(b[1]));
  const y = Math.cos(radians(a[1])) * Math.sin(radians(b[1])) - Math.sin(radians(a[1])) * Math.cos(radians(b[1])) * Math.cos(radians(b[0] - a[0]));
  return (Math.atan2(x, y) * 180 / Math.PI + 360) % 360;
}

export const replayCadenceMs = 10_000;
export function cebuOneWayRoute() {
  const geo: unknown = JSON.parse(readFileSync(new URL('./fixtures/cebu-01k-parkmall-urgello.geojson', import.meta.url), 'utf8'));
  assert(geo && typeof geo === 'object' && 'type' in geo);
  const geometry = geo.type === 'Feature' && 'geometry' in geo ? geo.geometry : geo;
  assert(geometry && typeof geometry === 'object' && 'type' in geometry && geometry.type === 'LineString');
  assert('coordinates' in geometry && Array.isArray(geometry.coordinates));
  const positions: unknown[] = geometry.coordinates;
  assert(positions.length >= 8 && positions.length <= 10000);
  const coords = positions.map((pos): Coordinate => {
    assert(Array.isArray(pos) && pos.length === 2);
    const values: unknown[] = pos;
    const [longitude, latitude] = values;
    assert(typeof longitude === 'number' && longitude > 123.8 && longitude < 124);
    assert(typeof latitude === 'number' && latitude > 10.2 && latitude < 10.4);
    return [longitude, latitude];
  });
  const from = coords[0]!;
  const to = coords.at(-1)!;
  assert(meters(from, [123.933,10.325]) < 850 && meters(to,[123.890,10.303]) < 1100, 'Route must run Parkmall to Urgello only');
  const distance = [0];
  for (let i=1;i<coords.length;i++) {
    const n = meters(coords[i-1]!, coords[i]!);
    assert(n <= 600, 'Route has an implausibly long gap');
    distance.push(distance[i-1]! + n);
  }
  const total = distance.at(-1)!;
  assert(total >= 4000 && total <= 12000, 'Expected a plausible one-way Cebu city trip');
  const points: {lat:number;lon:number;speed:number;bearing:number}[]=[];
  const stops = [0.24,0.52,0.74].map(r=>r*total);
  function sample(at: number, kmh: number) {
    const idx = distance.findIndex((d,i)=>i>0 && d>=at);
    const end = idx > 0 ? idx : coords.length-1;
    const a=coords[end-1]!, b=coords[end]!;
    const f=Math.max(0,Math.min(1,(at-distance[end-1]!)/Math.max(0.01,distance[end]!-distance[end-1]!)));
    points.push({lon:+(a[0]+(b[0]-a[0])*f).toFixed(6),lat:+(a[1]+(b[1]-a[1])*f).toFixed(6),
      speed:+(kmh/1.852).toFixed(2),bearing:+heading(a,b).toFixed(1)});
  }
  sample(0,0);
  let at=0;
  let speed=0;
  for (const stop of [...stops,total]) {
    while (at < stop - 0.001) {
      const remaining=stop-at;
      const target = Math.max(8,Math.min(29,24 + 4*Math.sin(at/320),Math.sqrt(2*0.78*remaining)*3.6));
      speed = Math.max(6, Math.min(target,speed+7));
      const step=speed/3.6*replayCadenceMs/1000;
      if (step>=remaining) {at=stop;sample(at,0);break;}
      at+=step;
      sample(at,speed);
    }
    sample(at,0);
    speed=0;
  }
  assert(points.length >= 40 && points.length <= 270, 'Expected 7–45 minutes of paced fixes');
  return { points, totalMeters: Math.round(total) };
}
