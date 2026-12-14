"""Bangun isi tabel `polygon_kph_overlay` (wilayah KPH per poligon KPS/Hutan Adat).

Dijalankan DI LUAR app (geopandas tidak ada di requirements app): venv terpisah
dengan geopandas/shapely/pyogrio/pyproj. Jalankan ulang saat data PS/Hutan Adat
di SHP_DIR atau shp KPH diganti. Langkah (lihat "Wilayah KPH" di CLAUDE.md):

  1. Ekspor geometri poligon aktif (READ-ONLY):
     docker exec gealgeolgeo-postgis psql -U gealgeolgeo -d etaseneu -c "COPY (SELECT id,
       layer_key, ST_AsHEXEWKB(geometry) FROM polygon_metadata WHERE is_active) TO STDOUT
       WITH CSV HEADER" > pm_active.csv
  2. python -I build_kph_overlay.py pm_active.csv /data/storage/shp/KPH/KPH.shp kph_overlay.csv
  3. Muat ke DB PRODUKSI (konfirmasi dulu -- tidak ada staging):
     BEGIN; TRUNCATE polygon_kph_overlay; \copy polygon_kph_overlay FROM kph_overlay.csv
     WITH (FORMAT csv, HEADER true); COMMIT;

Input : pm_active.csv (id, layer_key, hex EWKB 4326) hasil COPY read-only.
Output: CSV siap COPY ke tabel polygon_kph_overlay (semua irisan > 0;
        ambang 1% / 1 ha diterapkan saat dibaca di postgres_store/_kph.py).
Luas dihitung di ESRI:54034 (equal-area).
"""

import sys

import geopandas as gpd
import pandas as pd
import shapely

PM, KPH, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
CRS = "ESRI:54034"

pm = pd.read_csv(PM)
pm = gpd.GeoDataFrame(
    pm[["id"]], geometry=shapely.from_wkb(pm["st_ashexewkb"].values), crs="EPSG:4326"
).to_crs(CRS)
pm["geometry"] = shapely.make_valid(pm.geometry.values)
pm["luas_poligon_ha"] = pm.geometry.area / 1e4

kph = gpd.read_file(KPH, engine="pyogrio", columns=["JENIS_KPH", "ORGANISASI", "NAMOBJ"]).to_crs(CRS)
kph["geometry"] = shapely.make_valid(shapely.force_2d(kph.geometry.values))

pairs = gpd.sjoin(pm[["id", "geometry"]], kph, how="inner", predicate="intersects")
left = pm.set_index("id").geometry.loc[pairs["id"]].values
right = kph.geometry.values[pairs["index_right"].to_numpy()]
pairs["luas_ha"] = shapely.area(shapely.intersection(left, right, grid_size=0.01)) / 1e4

# ORGANISASI kosong (NULL) di ~40 ribu fitur (mis. Papua Barat Daya) -> dropna=False
# supaya baris itu tidak terbuang; nama_kph dibiarkan NULL, tampilan pakai unit_kph.
agg = pairs.groupby(["id", "JENIS_KPH", "ORGANISASI", "NAMOBJ"], dropna=False)["luas_ha"].sum().reset_index()
agg = agg[agg.luas_ha > 0].merge(pm[["id", "luas_poligon_ha"]], on="id")
agg["persen"] = 100 * agg.luas_ha / agg.luas_poligon_ha
agg = agg.rename(columns={
    "id": "polygon_metadata_id", "JENIS_KPH": "jenis_kph",
    "ORGANISASI": "nama_kph", "NAMOBJ": "unit_kph",
})
agg["luas_ha"] = agg.luas_ha.round(4)
agg["persen"] = agg.persen.round(4)
cols = ["polygon_metadata_id", "jenis_kph", "nama_kph", "unit_kph", "luas_ha", "persen"]
agg[cols].to_csv(OUT, index=False)

keep = agg[(agg.persen >= 1) | (agg.luas_ha >= 1)]
c = keep.groupby("polygon_metadata_id").size()
print(f"baris: {len(agg)} | lolos ambang: {len(keep)} | poligon ber-KPH: {len(c)} / {len(pm)}"
      f" | 1 KPH: {(c == 1).sum()} | 2: {(c == 2).sum()} | >=3: {(c >= 3).sum()}"
      f" | total% maks: {agg.groupby('polygon_metadata_id').persen.sum().max():.2f}")
