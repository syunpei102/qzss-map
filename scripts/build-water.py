#!/usr/bin/env python3
"""下地に常時描く湖(public/data/water.geojson)を作るビルド時スクリプト．

湖: 国土地理院 最適化ベクトルタイルのズーム8にある水域(WA, vt_code=5231)

使い方(shapelyとtippecanoeが必要):
    pmtiles extract https://cyberjapandata.gsi.go.jp/xyz/optimal_bvmap-v1/optimal_bvmap-v1.pmtiles \
        /tmp/gsi-z8.pmtiles --minzoom=8 --maxzoom=8
    python3 scripts/build-water.py /tmp/gsi-z8.pmtiles
"""
import json
import math
import pathlib
import subprocess
import sys

from shapely.geometry import MultiPolygon, Polygon, mapping, shape
from shapely.ops import unary_union

DATA = pathlib.Path(__file__).resolve().parent.parent / 'public' / 'data'
LAKE_VT_CODE = 5231
MIN_LAKE_KM2 = 4.0
MIN_ISLAND_KM2 = 0.3
LAKE_TOLERANCE = 0.0015  # 度(約150m)


def area_km2(geometry):
    return geometry.area * 111 * 111 * math.cos(math.radians(geometry.centroid.y))


def lake_polygons(decoded, layer=None):
    """tippecanoe-decodeの入れ子のFeatureCollectionから湖の面を取り出す．"""
    if decoded.get('type') == 'FeatureCollection':
        layer = decoded.get('properties', {}).get('layer', layer)
        for child in decoded['features']:
            yield from lake_polygons(child, layer)
    elif layer == 'WA' and decoded['properties'].get('vt_code') == LAKE_VT_CODE:
        yield shape(decoded['geometry']).buffer(0)


def rounded(coordinates):
    if isinstance(coordinates[0], (int, float)):
        return [round(coordinates[0], 4), round(coordinates[1], 4)]
    return [rounded(c) for c in coordinates]


def feature(kind, geometry):
    g = mapping(geometry)
    return {'type': 'Feature', 'properties': {'kind': kind},
            'geometry': {'type': g['type'], 'coordinates': rounded(g['coordinates'])}}


def build_lakes(pmtiles):
    text = subprocess.run(['tippecanoe-decode', pmtiles], check=True, capture_output=True, text=True).stdout
    # タイル境界で分割された面を，わずかに膨らませて結合する
    merged = unary_union([p.buffer(2e-4) for p in lake_polygons(json.loads(text))]).buffer(-2e-4)
    lakes = []
    for polygon in sorted(getattr(merged, 'geoms', [merged]), key=area_km2, reverse=True):
        if area_km2(polygon) < MIN_LAKE_KM2:
            continue
        islands = [r for r in polygon.interiors if area_km2(Polygon(r)) >= MIN_ISLAND_KM2]
        lakes.append(Polygon(polygon.exterior, islands).simplify(LAKE_TOLERANCE))
    return MultiPolygon(lakes)


def main():
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    lakes = build_lakes(sys.argv[1])
    output = DATA / 'water.geojson'
    output.write_text(json.dumps({'type': 'FeatureCollection', 'features': [feature('lake', lakes)]},
                                 separators=(',', ':')))
    print(f'{len(lakes.geoms)} lakes, {output.stat().st_size} bytes')


if __name__ == '__main__':
    main()
