import osmium, json, gzip, time, hashlib, os, argparse, pathlib, base64
from collections import Counter
from shapely.geometry import shape, LineString
from shapely.prepared import prep
parser=argparse.ArgumentParser(description='Build the VALRYDE prepared Cebu road-network package from a public regional OSM extract.')
parser.add_argument('--road-pbf',required=True)
parser.add_argument('--coverage',required=True)
parser.add_argument('--source-date',required=True)
parser.add_argument('--out',required=True)
args=parser.parse_args()
start=time.time()
coverage=json.load(open(args.coverage))['geometry']
prepared=prep(shape(coverage).buffer(0.0045))
roads={'motorway','motorway_link','trunk','trunk_link','primary','primary_link','secondary','secondary_link','tertiary','tertiary_link','unclassified','residential','living_street','service','road','track'}
class Handler(osmium.SimpleHandler):
 def __init__(self): super().__init__();self.nodes={};self.ways=[];self.restrictions=[];self.used=set();self.wids=set()
 def node(self,n): self.nodes[n.id]=(round(n.location.lon,6),round(n.location.lat,6))
 def way(self,w):
  t=dict(w.tags)
  if t.get('highway') not in roads:return
  refs=[n.ref for n in w.nodes]
  if len(refs)<2 or any(n not in self.nodes for n in refs):return
  if not prepared.intersects(LineString([self.nodes[n] for n in refs])):return
  # Keep source tags necessary for safe motor-vehicle access/direction matching.
  t={k:v for k,v in t.items() if k in ('highway','oneway','junction','access','vehicle','motor_vehicle','motorcar','bus','psv','service','bridge','tunnel','layer','name','maxspeed') or ':conditional' in k or k.startswith('oneway:') or k.startswith('access:') or k.startswith('motor_vehicle:') or k.startswith('motorcar:') or k.startswith('vehicle:')}
  self.ways.append([w.id,refs,t]);self.used.update(refs);self.wids.add(w.id)
 def relation(self,r):
  t=dict(r.tags)
  if not t.get('type','').startswith('restriction'):return
  mem=[[m.type,m.ref,m.role] for m in r.members]
  if any(typ=='w' and id in self.wids for typ,id,role in mem):
   self.restrictions.append([r.id,{k:v for k,v in t.items() if k=='type' or k.startswith('restriction') or k=='except'},mem])
h=Handler();h.apply_file(args.road_pbf)
package={'format':'valryde-road-source-poc-v1','sourceDate':args.source_date,'region':'cebu','source':'OpenStreetMap contributors via Geofabrik','sourceUrl':'https://download.geofabrik.de/asia/philippines/philippines-'+args.source_date[2:].replace('-','')+'.osm.pbf','attribution':'© OpenStreetMap contributors','license':'ODbL-1.0','coverage':{'boundary':coverage,'name':'Cebu Province, Cebu City, Mandaue and Lapu-Lapu','routingBufferDegrees':0.0045},'nodes':[[id,*h.nodes[id]] for id in sorted(h.used)],'ways':h.ways,'restrictions':h.restrictions}
raw=json.dumps(package,separators=(',',':'),ensure_ascii=False).encode();packed=gzip.compress(raw,compresslevel=6,mtime=0)
out=pathlib.Path(args.out)
out.mkdir(parents=True,exist_ok=True)
parts=[]
for i,start_byte in enumerate(range(0,len(packed),192000)):
    name=f'part-{i:03}.b64'
    (out/name).write_bytes(base64.b64encode(packed[start_byte:start_byte+192000]))
    parts.append(name)
manifest={'sourceDate':args.source_date,'region':'cebu','sha256':hashlib.sha256(packed).hexdigest(),'bytes':len(packed),'chunks':parts}
(out/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
print(json.dumps({**manifest,'uncompressedBytes':len(raw),'nodes':len(h.used),'ways':len(h.ways),'restrictions':len(h.restrictions),'elapsedSeconds':round(time.time()-start,1)},indent=2))
