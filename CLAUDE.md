# CLAUDE.md

Panduan untuk Claude Code (dan agent lain) saat bekerja di repo ini.

## Apa sistem ini

**ETA SENEU** — sistem peringatan dini & rekapitulasi titik panas (hotspot) yang beririsan dengan
poligon **Perhutanan Sosial (KPS)** dan **Hutan Adat**. Backend FastAPI + PostgreSQL/PostGIS,
frontend React/Vite/TypeScript (peta Leaflet). Dipakai untuk memantau kebakaran hutan dan lahan di
kawasan-kawasan tersebut, dengan data hotspot dari NASA FIRMS dan data luas bekas terbakar dari
rekap resmi Kementerian Kehutanan (Kemenhut).

> Catatan penamaan: instansi ini **Kementerian Kehutanan (Kemenhut)** — sebelumnya KLHK. Teks yang
> tampil ke pengguna (label PDF/XLSX/kartu frontend) sudah memakai "Kementerian Kehutanan". Sebagian
> identifier kode masih memakai `klhk` (`burned_area_klhk_service.py`, endpoint
> `/api/burned-area/refresh-klhk`, env `KLHK_BURNED_AREA_DIR` / `HOST_KLHK_BURNED_AREA_DIR`, tabel
> `klhk_burned_features`, nama test) dan **sengaja dibiarkan** — jangan ikut di-rename.

## ⚠️ Bahaya #1: TIDAK ADA pemisahan database dev/test/production

`backend/.env` (dan `.env.dokploy` di server) menunjuk ke **database produksi yang sama** yang
dipakai sistem yang sedang berjalan untuk pengguna sungguhan. Tidak ada database test terpisah.

Ini pernah benar-benar menyebabkan insiden produksi: test `LayerService` yang tidak menyuntikkan
store yang dinonaktifkan terhubung ke `DATABASE_URL` asli, melihat cuma direktori fixture kecil,
lalu `GeoJsonSyncService.sync_all()` menganggap SEMUA layer produksi lain "sudah dihapus" dan
menonaktifkannya. Lihat docstring `_DisabledPostgresStore` di `backend/app/tests/test_layer_service.py`.

**Aturan wajib**: setiap test yang menyentuh `PostgresStore`, `LayerService`, atau
`GeoJsonSyncService` HARUS menyuntikkan store yang dinonaktifkan (pola `_DisabledPostgresStore` /
`_Disabled*` / `DisabledStore` yang sudah dipakai di `test_layer_service.py`, `test_layers_api.py`,
`test_point_match_service.py`, `test_burned_area_report.py`, `test_burned_area_klhk_service.py`).
Jangan pernah menjalankan operasi tulis (sync, upsert, refresh) dari sesi eksplorasi/dev lokal tanpa
sadar bahwa itu langsung mengubah data produksi.

Sebelum menjalankan skrip satu-kali (migrasi data, backfill, dsb.) terhadap DB ini, pikirkan dua kali
— tidak ada "staging" untuk berlatih dulu.

## Arsitektur Backend (`backend/app/`)

```
api/            # satu file per domain: hotspots, hotspot_clusters, layers, polygons,
                # burned_area, land_cover, export, point_match, scheduler, stats, weather,
                # wind, smoke, cache, metrics, auth. router.py merakit semuanya ke api_router (prefix /api).
core/           # config.py (Settings via pydantic-settings), auth.py (admin API key + JWT multi-user)
models/         # Pydantic models: hotspots, layers, polygons, query (HotspotQuery)
services/       # logika bisnis (lihat di bawah)
services/postgres_store/  # paket mixin (lihat di bawah)
tests/          # ~34 file test datar, fixtures/shp/ untuk GeoJSON sampel
templates/      # Jinja2, dipakai agency_pdf_service.py (WeasyPrint)
main.py         # create_app(), CORS ke frontend_origin, lifespan menjadwalkan
                # scheduler hotspot & scheduler burned-area di background
```

### `services/postgres_store/` — paket mixin per domain

Dulu satu file 1500+ baris (God Object) yang mencampur 8 tanggung jawab; sekarang `PostgresStore`
di `__init__.py` cuma `class PostgresStore(_ConnectionMixin, _LayerRegistryMixin,
_PolygonMetadataMixin, _HistoryArchiveMixin, _CacheMixin, _SchedulerMetricsMixin,
_HotspotObservationMixin, _PolygonRelationMixin, _SpatialMatchMixin, _BurnedAreaMixin)` — API publik
tidak berubah (`from app.services.postgres_store import PostgresStore`).

| File | Tanggung jawab |
|---|---|
| `_base.py` | Koneksi psycopg (autocommit=True), probe `enabled`, helper JSON |
| `_layers.py` | Registry layer GeoJSON (tabel `layers`) |
| `_polygons.py` | Metadata poligon KPS/Hutan Adat (`polygon_metadata`) |
| `_history.py` | Arsip hotspot tahunan (`hotspot_history_archives`) |
| `_cache.py` | Cache generik berbasis tabel (`api_cache_entries`) |
| `_scheduler.py` | State/metrik scheduler sync NASA FIRMS (`hotspot_sync_state`) |
| `_hotspots.py` | Titik hotspot mentah dari NASA (`hotspot_observations`) |
| `_relations.py` | Ringkasan agregat per poligon per tahun (WIB) + refresh penuh + upsert relasi |
| `_hotspot_match.py` | **Mesin pencocokan spasial hotspot↔poligon (satu definisi "di dalam")**: rekonsiliasi relasi, laporan integritas — lihat bagian "Hotspot ↔ Poligon" di bawah |
| `_spatial.py` | Pencocokan titik→poligon massal (fitur "Cek Titik ke KPS") |
| `_burned_area.py` | Luas bekas terbakar per poligon per bulan (`burned_area_summary`) |
| `_land_cover.py` | Tutupan lahan per poligon per tahun (`land_cover_analysis`, `land_cover_year_class`, `land_cover_year_geom`) |

Karena `connection()` pakai `autocommit=True`, temp table butuh `ON COMMIT PRESERVE ROWS`.

### Layanan kunci lain

- `hotspot_service.py` — orkestrasi fetch/filter hotspot NASA FIRMS vs layer aktif, caching, stats.
  **Punya `print(debug_log, flush=True)` di baris ~194** yang mencetak blok debug filter
  (rentang tanggal, jumlah sebelum/sesudah filter, hotspot pertama/terakhir) ke stdout di SETIAP
  query — bukan bug, memang disengaja untuk diagnosis "kenapa hasil ga sesuai filter", tapi berisik
  di log produksi dan tidak konsisten dengan modul lain yang pakai `logging`.
- `layer_service.py` — baca/list layer GeoJSON dari `SHP_DIR`, reproject ke WGS84 kalau perlu, beri
  nama ramah berdasar prefix filename (`PS_` → "Perhutanan Sosial", `HUTAN_ADAT` → "Hutan Adat").
  **Catatan**: dataset aktif saat ini `psagustus2026.geojson` TIDAK diawali `PS_`, jadi kemungkinan
  tampil dengan nama file mentah, bukan nama ramah — cek kalau ada laporan "nama layer aneh".
- `spatial_service.py` — filter titik-dalam-poligon pakai Shapely `STRtree`, cache in-process.
- `geojson_sync_service.py` — parse/normalisasi GeoJSON dari `SHP_DIR`, sync ke Postgres. Tempat
  fungsi `_field_value(properties, *keys)` — alias nama field lintas skema (KPS pakai `LEMBAGA`,
  Hutan Adat pakai `NAMA_MHA`/`NAMOBJ`). **Kalau menambah field baru dari properti GeoJSON, cek juga
  apakah `spatial_service.py` dan `layer_service.py` punya reimplementasi terpisah yang perlu ikut
  di-update** — pernah ada bug lembaga Hutan Adat tampil sebagai nama layer mentah karena dua
  tempat itu belum ikut dapat alias field yang sama.
- `burned_area_klhk_service.py` — streaming parse (via `ijson`) file GeoJSON resmi Kementerian
  Kehutanan "Areal Kebakaran Hutan dan Lahan", filter cuma akurasi H/M (L dan data tidak lengkap
  dibuang sesuai aturan Kementerian Kehutanan sendiri), map nama bulan Indonesia → angka bulan.
- `export_service.py` — Excel (openpyxl + chart) untuk laporan hotspot/skema/agency.
- `pdf_export_service.py` — PDF ReportLab (laporan umum, dibatasi 1500 baris tabel detail untuk
  performa — lihat `HOTSPOT_DETAIL_TABLE_MAX_ROWS`); `agency_pdf_service.py` — PDF WeasyPrint/Jinja2
  khusus per lembaga.
- `nasa_client.py` — wrapper httpx async ke NASA FIRMS CSV API. Sengaja LOG error mentah (bukan
  re-raise ke client) karena URL FIRMS menyertakan `MAP_KEY` rahasia di path-nya.
- `burned_area_service.py` — jalur GEE/MODIS/VIIRS **lama, sudah tidak dipakai** (lihat bahaya #2).
- `burned_area_s2_service.py` — **analisis MANDIRI** bekas terbakar dari Sentinel-2 L2A dNBR via GEE,
  supaya tidak perlu menunggu rekap Kementerian Kehutanan. Dijalankan **manual lewat skrip**
  (`BurnedAreaS2Service().analyze_month(year, month, provinces=None)`, `provinces` opsional untuk
  membatasi refresh ke provinsi tertentu — dipakai 2026-09-23 untuk refresh Kalimantan Tengah saja,
  lebih cepat & aman daripada nasional penuh), TIDAK ada endpoint admin/tombol UI/scheduler —
  frekuensinya ikut terbitnya rekap Kementerian Kehutanan. Endpoint yang ada cuma `GET /api/burned-area/s2-overlay`
  (baca hasil untuk lapisan peta). Menyasar SEMUA poligon aktif
  (`psagustus2026` + `HUTAN_ADAT_APR26`), hotspot = penanda keyakinan bukan filter. Formula
  divalidasi: `dNBR = median(NBR pre) − median(NBR post)` (BUKAN max/min — ekstrem + ambang longgar
  menghasilkan ~20× angka Kementerian Kehutanan), mask `dNBR≥0.40 AND dNDVI≥0.15 AND NDVI_pre≥0.30 AND MNDWI<−0.05 AND
  nobs≥2`, lalu `connectedPixelCount≥25` (~1 ha @ 20 m). **Fusi SAR (`enable_sar_fusion=True` default,
  `_sar_mask()`)** — Sentinel-1 C-Band VH (`COPERNICUS/S1_GRD`), `deltaVH = median(VH pre) −
  median(VH post) ≥ 2.0` lalu `connectedPixelCount≥25` juga; hasilnya CUMA dipakai menambah piksel di
  mana optik kurang observasi (`scar_c.unmask(0).Or(sar_c.And(nobs < NOBS_MIN).unmask(0))`) — bukan
  AND/OR penuh ke seluruh area, supaya radar (tembus awan/asap) menyelamatkan area yang optik-nya
  terhalang, tanpa mengubah angka di area yang datanya sudah cukup dari S2 sendiri. Ini bagian dari
  formula yang SAMA dipakai semua poligon sejak awal, bukan opsi terpisah.
  **Bug `.unmask(0)` ditemukan & diperbaiki 2026-09-27** (analisis ad hoc tile Sentinel-2 T52MGS
  Kepulauan Tanimbar, di luar cakupan poligon KPS/Hutan Adat — dibandingkan ke data manual akurasi
  H/M Kementerian Kehutanan): sebelum perbaikan, `.Or()` dipanggil TANPA `.unmask(0)` dulu. Piksel GEE
  yang gagal gerbang ditandai **masked** (bukan `0`), dan `.Or()` antara dua citra yang sama-sama
  masked di luar wilayah kandidatnya masing-masing **TIDAK menyatukan wilayahnya** — hasilnya cuma
  valid di irisan keduanya. Terbukti nyata di tile itu: `scar_c.Or(...)` (versi lama) = 1.138,7 ha,
  padahal `scar_c` SENDIRIAN (tanpa SAR sama sekali) = 1.605,5 ha — menambah jalur deteksi SAR justru
  MENGURANGI luas, mustahil untuk union yang benar. Setelah `.unmask(0)`: 1.787,0 ha (naik +57%,
  mendekati rekap manual Kementerian Kehutanan 1.833–1.919 ha di tile yang sama). Karena fusi SAR
  aktif default sejak awal, bug ini kemungkinan meremehkan hasil di SEMUA analisis S2 sebelumnya yang
  memakai fusi SAR (termasuk yang jadi rujukan validasi Kalbar) — bukan cuma Tanimbar. Baris lama di
  tabel `s2_burned_area` TIDAK otomatis dihitung ulang (`analyze_month` manual per provinsi/bulan);
  perlu dijalankan ulang kalau ingin angka historis ikut terkoreksi.
  **SAR sbg bukti independen, `DNBR_SAR_FLOOR=0.15`** (2026-09-27, sesudah bug fix di atas) — beda dari
  fallback `nobs<NOBS_MIN` di atas (yang cuma jalan saat data optik KURANG), jalur ini mengevaluasi SAR
  TERLEPAS dari nobs. Ditemukan dari 2 kasus nyata terpisah (poligon 61,5 ha tile Tanimbar T52MGS, dan
  titik di KPS LPHD Kalibandung Kubu Raya Kalbar): SAR kuat (deltaVH 2,0–3,1, DI ATAS ambang 2,0) tidak
  pernah dicek karena `nobs>=2` (data optik cukup) — padahal dNBR di kedua kasus dekat-tapi-di-bawah
  ambang (0,28–0,35 vs 0,40) dan NDVI jelas menurun juga. `sar_c.And(dnbr.gte(DNBR_SAR_FLOOR)).And(nobs.gte(NOBS_MIN))`
  — syarat dNBR (jauh di bawah `DNBR_MIN`) menjaga arah supaya bukan SAR sendirian yang bisa salah
  tangkap perubahan non-kebakaran (logging, banjir, angin kencang). Dampak terukur Kalibandung Agustus
  2026: 440,99→479,16 ha (+8,7%, wajar — 4 bercak kecil baru, bukan lonjakan).
  **Pembersihan vektor pasca-`reduceToVectors`** (`_clean_burned_polygon`, sama tanggal) — raster 20 m
  yang divektorkan mentah menghasilkan fragmen sekecil 1 piksel (0,04 ha, bikin bingung petugas QC)
  dan "lubang donat" di tengah poligon besar (piksel yang gagal gerbang di antara piksel yang lolos).
  Sekarang dibersihkan di `_clip_to_polygon`: fragmen & lubang **kecil** (`_MIN_FRAGMENT_HA=0.3`,
  `_MIN_HOLE_HA=0.2`, MMU sama seperti ambang cluster) dibuang/ditutup, lubang **besar** (mis. badan air
  nyata di tengah area terbakar) SENGAJA dipertahankan. Smoothing pakai **Chaikin corner-cutting**
  (`_chaikin_ring`), BUKAN `buffer(+r).buffer(-r)` — dicoba lebih dulu, terbukti bisa menggembungkan
  luas sampai 2,6× lipat (dua kali dilatasi lalu erosi tidak konservasi luas untuk bentuk kompleks),
  Chaikin hampir tidak mengubah luas.
  **Ambang cluster gambut-aware (`enable_gambut_cluster_relax=True` default, 2026-09-24)** — di dalam
  poligon gambut (`ref_gambut_feg`, lihat bagian "Layer Gambut FEG" di bawah), ambang minimum cluster
  diperkecil ke `MIN_CLUSTER_PX_GAMBUT=12` piksel (~0,48 ha) dari `MIN_CLUSTER_PX=25` (~1 ha) di luar
  gambut — kebakaran gambut sering membara di bawah permukaan dan meninggalkan bercak lebih kecil/
  terpecah dibanding kebakaran lahan mineral. **BEDA dari formula inti di atas: ambang ini BELUM
  divalidasi terhadap rekap Kementerian Kehutanan** (tidak ada data lapangan gambut-vs-non-gambut
  untuk kalibrasi) — nilai literatur remote sensing kebakaran gambut tropis, sengaja konservatif
  (separuh ambang normal, bukan ekstrem). `_gambut_mask()`: geometri gambut diambil per-bbox provinsi
  lewat `postgres_store/_gambut.py::read_gambut_mask_geometry()` (UNION dulu baru
  `ST_SimplifyPreserveTopology` ~110 m — union 2.263 poligon Kalbar/±625rb titik jadi satu geometri
  gabungan sebelum disederhanakan, baru ±15rb titik, cukup ringan buat satu `ee.Feature` inline),
  dirasterisasi ke mask biner via `ee.Image(0).paint(fc, 1)`; non-fatal (log warning, ambang normal
  dipakai) kalau gagal atau provinsi tidak punya gambut sama sekali. Dampak terukur di Kalimantan
  Barat (re-analisis 2026-09-24): Agustus 115→120 poligon (+34 ha), September tetap 28 poligon (+25
  ha) — kenaikan moderat, bukan lonjakan drastis, konsisten dengan tujuan "menangkap bercak kecil
  yang sebelumnya terbuang", bukan melonggarkan semua ambang. Diproses per-provinsi (1 komposit raster per
  bbox provinsi + `reduceRegions` batched). Hasil disimpan di tabel **TERPISAH `s2_burned_area`**
  (mixin `postgres_store/_s2_burned_area.py`), TIDAK dicampur ke `burned_area_summary` — angkanya
  estimasi belum terverifikasi. Dua tempat tampil di frontend: lapisan peta utama "Estimasi
  Sentinel-2" (oranye putus-putus) di `HotspotMap.tsx` (`useS2BurnedAreaOverlay` →
  `GET /api/burned-area/s2-overlay`), DAN bagian "Estimasi bekas terbakar (Sentinel-2)" di kartu
  Detail KPS (`KpsDetailView.tsx` → `GET /api/burned-area/s2-summary?polygon_ids=...`), terpisah dari
  angka Kementerian Kehutanan di kartu yang sama. Analisis dijalankan `analyze_month()` (butuh env GEE); menampilkan
  hasilnya TIDAK butuh env — cuma baca tabel. **Peringatan kuota GEE terlihat 2026-09-23** ("Your
  project has exceeded the compute quota of its noncommercial tier and is currently in restricted
  mode") saat menjalankan `analyze_month` — run tetap selesai (327 poligon, ~3,7 menit), tapi kalau
  run berikutnya gagal/timeout tanpa sebab jelas, cek dulu status kuota GEE project ini sebelum
  curiga ke kode.
  **Di kartu Detail KPS, luas & poligon bekas terbakar (S2 DAN Kementerian Kehutanan) SENGAJA tidak
  ikut saringan rentang waktu** (keputusan user) — dulu `effectiveS2*`/`effectiveBurned*` di
  `KpsDetailView.tsx` menyaring baris/fitur ke `customStartDate..customEndDate` lewat `isPeriodInRange`
  (dihapus); sekarang keduanya alias langsung ke state penuh (`s2BurnedRows`/`s2BurnedGeometry`/
  `burnedAreas`/`burnedGeometry`), `burnedAreaStats` selalu pakai `uniqueHa` (ST_Union server).
  Rentang kustom cuma menyaring titik hotspot.
  **`GET /api/burned-area/s2-overlay` tanpa `year`+`month` sekarang mengembalikan SEMUA periode
  digabung** (bukan lagi `latest_s2_burned_area_period()` — keputusan user, biar Agustus + September
  tampil sekaligus di Live Map); satu poligon bisa muncul >1 fitur (satu per bulan). `meta.year`/
  `meta.month` jadi `null` di mode gabungan, ada `meta.periods` (`["2026-08","2026-09"]`). Feature
  `properties` kini bawa `year`/`month`. Beri `year`+`month` di query untuk satu periode saja.
  Toggle overlay di `HotspotMap.tsx` (`showS2Burned`) tetap **default mati** (keputusan user: Live
  Map manual, tempat lain seperti Detail KPS otomatis).
  **Dedup overlap antar-periode di mode gabungan (2026-09-27)** — poligon yang terbakar di >1 bulan
  (mis. Agustus DAN September) sering beririsan spasial secara signifikan, BUKAN karena kebakaran
  baru, tapi karena `analyze_month` per bulan independen dan jendela pra-kebakaran bulan N+1 (46
  hari sebelum awal bulan) tumpang tindih bulan N — bekas Agustus yang belum "terserap" jadi
  baseline September ikut terdeteksi lagi. Ditemukan lewat kasus nyata LPHD Kalibandung (Kubu Raya,
  Kalbar): 137 ha dari 483 ha Agustus & 678 ha September ternyata beririsan, sementara hotspot di
  zona irisan itu anjlok 85→6 (indikasi kuat bukan reburn aktif).
  **Potongan per "bulan pertama terdeteksi" (2026-09-28, menggantikan versi `overlap_ha` 09-27)** —
  `_s2_period_pieces` (`postgres_store/_s2_burned_area.py`) memecah footprint poligon multi-periode
  jadi potongan TAK-tumpang-tindih: per (poligon, periode P) urut kronologis,
  `own(P) = geom(P) − union(periode < P)`, lalu `own ∩ union(periode > P)` = potongan
  "terdeteksi ulang" (`redetected_in` = periode belakangan itu) dan `own − union(periode > P)` =
  potongan biasa. Semua potongan mempartisi union → jumlah `piece_ha` = footprint riil; berlaku
  berapa pun jumlah bulan. Dipakai DUA tempat: (1) `GET /s2-overlay` mode gabungan (poligon
  multi-periode diganti potongan; `year`/`month` fitur = bulan pertama terdeteksi; properti baru
  `redetected_in`/`piece_ha`/`footprint_ha`/`periods_breakdown`; `meta.total_ha` = area_ha poligon
  satu-periode + Σ `piece_ha` multi-periode; `meta.total_ha_raw_sum` cuma debug; `meta.polygons` =
  jumlah POLIGON bukan fitur), (2) `GET /s2-summary` (Detail KPS: geometri jadi potongan + field
  baru `unique_ha` = footprint, padanan `unique_ha` Kemenhut; `rows` tetap per bulan). Mode satu
  periode (`year`+`month`) TIDAK berubah. `area_ha` raster per bulan TIDAK diubah, formula inti TIDAK
  disentuh. Kalibandung: Agustus-saja 346 ha, Agustus-terdeteksi-ulang-September 137 ha,
  September-saja 540 ha → footprint 1.024 ha (bukan 481+697=1.178). Serpihan < 0,1 ha sisa operasi
  overlay dibuang. **Perf + cache**: versi nasional ~15 detik (151 poligon multi-periode, geometri
  s/d 12rb vertex) → di-cache di `api_cache_entries` (`_s2_period_pieces_all_cached`, key = sidik
  jari `COUNT(*)` + `MAX(computed_at)` tabel → otomatis basi saat ada upsert baru, TTL 30 hari),
  hit ~1,4 detik; `analyze_month` memanggil `read_s2_burned_area_overlay()` di akhir untuk
  memanaskan cache (non-fatal). Per-KPS (`s2-summary`) ~0,3 detik tanpa cache. **Bug lama ikut
  diperbaiki**: `_cache.py::write_cache_entry` memakai `json` tanpa `import json` → tier DB
  `api_cache_entries` TIDAK PERNAH menulis sejak refactor mixin (`CacheService` diam-diam jatuh ke
  cache file saja); sekarang aktif lagi sesuai rancangan (TTL sama dgn tier file). Frontend
  `lib/s2Periods.ts`: warna TETAP per bulan kalender (`s2PeriodColor("YYYY-MM")`, Agustus 2026 =
  kuning `#facc15`, September = oranye `#f97316`, bulan berurutan selalu beda) supaya Live Map &
  Detail KPS konsisten; `s2PieceStyle` = isian warna bulan pertama + tepi putus-putus, potongan
  `redetected_in` = isian lebih pekat + tepi SOLID tebal warna bulan berikutnya. Legenda per bulan
  di chip "Estimasi Sentinel-2" (`.s2-period-legend`, cuma kalau >1 periode). Kartu Detail KPS
  menampilkan `unique_ha` (bukan jumlah mentah lagi) + catatan "±N Ha terdeteksi di lebih dari satu
  bulan dan dihitung sekali". **Test API yang memanggil `/s2-summary` WAJIB me-monkeypatch
  `PostgresStore.read_s2_burned_area_pieces` juga** — tanpa itu endpoint menembak DB produksi
  (Bahaya #1).
- `land_cover_service.py` — **analisis tutupan lahan per poligon** KPS/Hutan Adat, 2021–2025 (5
  tahun, dipersempit dari 2020–2025 semula), dari
  Sentinel-2 L2A via GEE + Random Forest (`ee.Classifier.smileRandomForest`, guru label Google
  Dynamic World, filter keyakinan ≥0,6). **6 kelas** (taksonomi kategori penggunaan lahan IPCC
  sejak formula v4, 2026-09-05 — keputusan user, bukan skema ad-hoc): `hutan`(Forest, hutan alam +
  mangrove) `pertanian`(Cropland, sawah/ladang/kebun **termasuk sawit**) `semak`(Grassland)
  `basah`(Wetland, badan air + rawa bervegetasi) `permukiman`(Settlement) `terbuka`(Other Land).
  Skema sebelumnya (`hutan|kebun|semak|pertanian|terbuka|air`, pemukiman di-skip) dipakai formula
  v2–v3; sawit TIDAK jadi kelas sendiri lagi tapi tetap dijaga eksplisit tidak jatuh ke "hutan" via
  guru Descals (lihat di bawah) — cuma target labelnya berubah jadi `pertanian`. **Formula hasil audit 2026-09-05**
  (dibandingkan vs DW mentah/Hansen/Descals di 5 poligon; versi lama: luas berosilasi ratusan ha
  antar-tahun & sawit 271 ha di Muaro Jambi terhitung "hutan"): (1) komposit = median **musim
  kemarau Mei–Okt** (`DRY_SEASON`), celah di-`unmask` median setahun penuh; (2) label latih =
  **argmax rata-rata probabilitas DW** setahun (bukan `mode()` label — bisa beda kelas dari yang
  dipakai ambang keyakinan); (3) piksel DW=trees yang ada di peta sawit Descals
  (`BIOPAMA/GlobalOilPalm/v1`, ref 2019, kelas 1/2) dipaksa ke `pertanian` (bukan kelas sawit
  tersendiri sejak v4 — lihat bullet taksonomi IPCC di atas) — peta itu cuma GURU, RF tetap
  mengklasifikasi tiap tahun dari citra; (4) `_postprocess_classified`: `setDefaultProjection`
  10 m → `unmask(DW tahun itu)` (lubang awan tadinya dibuang diam-diam, total < luas poligon) →
  `focal_mode` 3×3; (5) despike (sekarang `land_cover/temporal.py`, lihat bullet v3/v4): kelas
  t ≠ t−1 dan t−1 = t+1 → pakai t−1 (tahun ujung tidak diubah). OOB turun ke ~0,84 di area sawit —
  itu lebih jujur, bukan regresi. Karet/kebun campur berpohon rapat yang TIDAK ada di peta Descals
  masih bisa lolos ke "hutan". Kalau menambah kelas lagi: `CLASS_KEYS` ada di DUA tempat
  (`land_cover_service.py` + `postgres_store/_land_cover.py`) + `frontend/src/constants/landCover.ts`. **Hemat kuota GEE (2026-09-04)**: sampel latih 5 tahun
  di-`getInfo()` SEKALI lalu dikirim balik sebagai `FeatureCollection` literal
  (`_materialize_samples`) — tanpa ini tiap request berikutnya memaksa GEE mengulang
  `stratifiedSample` + komposit region ber-buffer 3 km dari nol; vektor per tahun = SATU
  `reduceToVectors` pakai `labelProperty="class_idx"` (bukan 1 panggilan per kelas); citra
  klasifikasi di-`clip(roi)` (buffer cuma untuk sampling). Total ≈ 12 request GEE per poligon
  (dulu ≈ 32). Jangan tambah `getInfo()` di dalam loop tahun/kelas tanpa alasan kuat. **Dua jebakan
  GEE yang pernah bikin peta rona KOSONG di produksi (2026-09-05) walau luasnya benar**: (1) citra
  hasil `.classify()` atas komposit median TIDAK berproyeksi (WGS84 1°) → `connectedPixelCount`
  MMU dihitung di skala 1° dan me-mask seluruh poligon; `_year_vectors_expr` WAJIB
  `setDefaultProjection("EPSG:3857", None, 10)` dulu. (2) `reduceToVectors` yang dievaluasi di
  DALAM `ee.Dictionary({...}).getInfo()` selalu mengembalikan 0 fitur (bahkan dengan `reproject`
  eksplisit) — `_year_evaluate` sengaja memakai DUA `getInfo()` terpisah (luas, lalu vektor),
  jangan digabung lagi demi hemat 5 request. Semua `reduceRegion`/`reduceToVectors`
  pakai `tileScale=GEE_TILE_SCALE` (4): poligon besar pernah gagal "User memory limit exceeded"
  (batas memori per-request GEE, bukan server kita); kalau masih habis, `_year_evaluate` mengulang
  SEKALI dengan vektor `VECTOR_FALLBACK_SCALE` (20 m) — luas per kelas tetap 10 m. On-demand: `POST /api/land-cover/analyze` `{polygon_id}` (query
  `?force=true` untuk analisis ulang) → job `BackgroundTasks` (`LandCoverService.analyze_polygon`,
  ~1–3 mnt), progres langkah live di dict modul-global `_LAND_COVER_RUN_STATE` (boleh hilang saat
  restart), **sumber kebenaran status = kolom `land_cover_analysis.status`**. Hasil di tabel
  TERPISAH `land_cover_analysis` / `land_cover_year_class` / `land_cover_year_geom` (mixin
  `postgres_store/_land_cover.py`, `_ensure_land_cover_tables` bikin tabel sendiri — tanpa migrasi
  manual) — di-cache permanen, tiap poligon dianalisis sekali. Baca hasil:
  `GET /api/land-cover/{status,result,overlay}` (TIDAK butuh env GEE). Guard: `not service.enabled`
  → 503; status `running` (poligon sendiri) → 409; status `done` tanpa `force` → 409. **Lock GLOBAL**
  (beda dari guard per-poligon di atas): `land_cover_any_running()` baca `_LAND_COVER_RUN_STATE`
  (dict proses, BUKAN kolom DB) — kalau poligon LAIN sedang beneran jalan di proses ini, `/analyze`
  balas 409 `{"busy_elsewhere": true}` dan `/status` ikut membawa `busy_elsewhere` — **`force` TIDAK
  melewati lock ini** (force cuma untuk override state basi poligon itu sendiri). Tujuannya satu
  analisis GEE/RF-training saja yang boleh jalan bersamaan di seluruh sistem, supaya user lain tidak
  rebutan kuota GEE/CPU. **Asumsi satu proses `api` (tanpa multi-worker)** — kalau nanti di-scale
  horizontal, lock ini perlu pindah ke DB/Redis. "Hutan" = tutupan berpohon; sawit dipaksa ke
  kelas `pertanian` lewat guru Descals (lihat bullet taksonomi IPCC v4), tapi karet/kebun campur
  berpohon rapat yang tidak ada di peta itu belum tentu terpisah dari "hutan".
  - **Fitur Sentinel-1 SAR + konsensus Hansen (2026-09-05, Langkah 2 menuju v3)**: paket
    `services/land_cover/` (sub-modul menerima `ee` sebagai argumen — TIDAK `import ee` di level
    modul). `sar.py`: `get_dominant_pass()` hitung scene ASC vs DESC `COPERNICUS/S1_GRD` (IW, VV+VH)
    untuk SELURUH rentang tahun dalam SATU `getInfo()` → satu orbit dipakai semua tahun (campur orbit
    = fitur berubah karena geometri pandang, bukan tutupan); seri/kosong/gagal → `DESCENDING`.
    `get_s1_composite()` = median tahunan VV/VH setelah `focal_median(15 m)` per scene, band
    `VH_VV_ratio = VH − VV` (band S1 sudah dB → rasio = selisih, BUKAN pembagian); mengembalikan
    `(image, size)` belum dievaluasi. `s1_scene_counts()` = jumlah scene per tahun, SATU `getInfo()`.
    Di service: `OPTICAL_FEATURE_NAMES` (12) + `SAR_FEATURE_NAMES` (3) = `FEATURE_NAMES` saat
    `USE_SAR`; per run `feature_names` ditentukan `_prepare_sar()` → SAR dipakai hanya kalau toggle
    nyala (`Settings.land_cover_use_sar`, env `LAND_COVER_USE_SAR`, default true) DAN tiap tahun punya
    ≥ `S1_MIN_SCENES` (4) scene; kalau tidak (S1B mati Des 2021 → 2022–2024 jarang di Indonesia
    timur), atau GEE gagal → **log warning, lanjut optik saja, tanpa exception**. SAR di-`addBands`
    ke komposit S2 SEBELUM `stratifiedSample` dan `classify()`; RF `inputProperties=feature_names`.
    `meta.feature_names` = fitur yang BENAR-BENAR dipakai; `meta.sar = {enabled, orbit_pass,
    scenes_per_year, min_scenes}` atau `{enabled:false, reason: toggle_off|no_count|
    insufficient_scenes|error: …}`. Biaya: +2 `getInfo()` per poligon (orbit + hitung scene).
    **Konsensus Hansen** (`_hansen_intact_forest`, `UMD/hansen/global_forest_change_2024_v1_12`):
    sampel latih DW=trees dibuang kecuali `treecover2000 ≥ 50` DAN (`lossyear == 0` ATAU
    `lossyear > tahun analisis`) — hutan yang sudah hilang sebelum/pada tahun itu tidak boleh jadi
    guru "hutan"; kelas lain tidak disentuh.
    Test: `test_land_cover_service.py` fake `_FakeColl.size_value` (class attr) mengatur jumlah
    scene S1 → jalur fallback diuji tanpa GEE.
  - **Konsensus WorldCover + aturan transisi temporal (2026-09-05)**. Keputusan user: **akurasi >
    cepat/hemat kuota GEE**. `land_cover/labels.py`: `consensus_mask()` — sampel latih (SEMUA
    kelas) yang oleh DW dianggap STABIL sejak 2021 (`DW(t) == DW(2021)`) harus disetujui
    `ESA/WorldCover/v200/2021` (`WORLDCOVER_MAP` — lihat mapping terkini di bullet taksonomi IPCC
    v4 di bawah); piksel yang DW anggap BERUBAH sejak 2021 lolos tanpa dicek (WorldCover cuma
    2021, tidak bisa menilai perubahan nyata — kalau dibuang, kelas yang cuma muncul di area
    terbakar kehilangan semua sampel). Piksel sawit (`is_palm`, dipaksa ke kelas `pertanian`)
    dapat toleransi tambahan lewat parameter generik `tolerated` di `consensus_mask()`: WorldCover
    menyebut sawit "tree cover" (sama kodenya dengan hutan alam), jadi tanpa toleransi ini sampel
    sawit akan SELALU "tidak setuju" dan habis dibuang — bukan salah label, tapi kehilangan
    seluruh sinyal pemisah hutan/sawit yang justru mau dijaga. Untuk tahun ≠ 2021 butuh
    `_dw_class_raw(2021)` tambahan (ekspresi GEE, TANPA `getInfo()` ekstra). Toggle
    `USE_CONSENSUS_LABELS` / `Settings.land_cover_use_consensus_labels`
    (`LAND_COVER_USE_CONSENSUS_LABELS`, default true). `SAMPLES_PER_CLASS_PER_YEAR` 100 → **200**
    (konsensus membuang sebagian); `MIN_SAMPLES_PER_CLASS` (30) → kelas di bawahnya dicatat
    `meta.labels.sparse_classes` + warning log (bukan error). `land_cover/temporal.py`:
    `apply_transition_rules()` — urutan `despike_symmetric` → `forest_gain_must_persist` (hutan di
    t, t−1 bukan hutan/pertanian, t+1 bukan hutan → t := t−1) → `cropland_to_forest_must_persist`
    (pertanian→hutan satu tahun → kembali pertanian, menangkap flicker sawit/hutan). Hanya tahun
    TENGAH yang bisa diubah, selalu ke kelas tetangga — tahun 2021 & 2025 tidak disentuh.
    `meta.temporal.rules` menyimpan daftar aturan yang dipakai. Test logika aturan pakai piksel
    skalar palsu yang benar-benar menghitung: `test_land_cover_rules.py`.
  - **Taksonomi 6 kelas standar IPCC = FORMULA v4 (2026-09-05, keputusan user)**. Skema ad-hoc
    sebelumnya (`hutan|kebun|semak|pertanian|terbuka|air`) diganti kategori penggunaan lahan IPCC:
    `hutan`(Forest) `pertanian`(Cropland — sawit DILEBUR ke sini, bukan kelas sendiri lagi)
    `semak`(Grassland) `basah`(Wetland — gabungan `air` lama + rawa bervegetasi DW
    `flooded_vegetation`) `permukiman`(Settlement, DW label 6 `built` **diaktifkan**, sebelumnya
    di-skip) `terbuka`(Other Land). `_DW_MAP` terkini: `0/3→basah, 1→hutan, 2/5→semak,
    4→pertanian, 6→permukiman, 7→terbuka` (8 salju tetap dibuang). `WORLDCOVER_MAP` terkini:
    `10/95→hutan, 20/30→semak, 40→pertanian, 50→permukiman, 60→terbuka, 80/90→basah` (70 salju,
    100 lumut tanpa padanan → dibuang). Pemisahan sawit/hutan TETAP
    dijaga eksplisit (guru Descals `BIOPAMA/GlobalOilPalm/v1`, `_dw_class_raw` mengembalikan
    `is_palm` terpisah) — cuma target labelnya `pertanian`, bukan kelas sawit tersendiri; lihat
    toleransi `tolerated` di bullet konsensus WorldCover di atas. `CLASS_KEYS` diubah di DUA
    tempat backend (`land_cover_service.py` + `postgres_store/_land_cover.py`, HARUS sinkron) +
    `frontend/src/constants/landCover.ts` (`LAND_COVER_FORMULA_VERSION = 4`). Kolom `class_key` DB
    adalah TEXT bebas (tanpa CHECK constraint) jadi rename kelas aman terhadap data lama — baris
    lama dengan kunci lama (`kebun`/`air`) tetap ada tapi otomatis "basi" lewat mekanisme
    `formula_version` di bawah (bukan tabrakan/duplikat kelas).
  - **Versi formula & metadata (2026-09-05/06)**: `FORMULA_VERSION` / `FORMULA_LABEL` di
    `land_cover_service.py` (v1 = sebelum audit 2026-09-05, v2 = formula audit tanggal itu, v3 =
    + SAR + konsensus Hansen/WorldCover + aturan transisi temporal, v4 = taksonomi IPCC, v5 = 5 kelas
    mandiri ETA SENEU tanpa model pihak ketiga, v6 = peningkatan akurasi lanskap KPS Nusantara dengan
    fenologi temporal ndvi_std + kelembaban NDMI tanpa bias sempit kelapa sawit, v7 = kalibrasi pemisah
    pertanian vs semak belukar tropis berbasis biomassa SAR VH, kelembaban NDMI & dinamika panen ndvi_std,
    serta eliminasi lubang spasial MMU lewat absorpsi modal tetangga, v8 = ambang batas spektral adaptif
    persentil lokal p15/p40/p65/p85 + koefisien variasi fenologi musiman ndvi_cv invarian-skala). Naikkan
    `FORMULA_VERSION` (+ `LAND_COVER_FORMULA_VERSION` frontend, WAJIB sama) tiap kali metode ATAU
    skema kelas berubah — SEMUA hasil versi lebih lama otomatis tampil badge "Metode lama" dan
    TIDAK dihitung ulang otomatis (admin hapus lalu jalankan lagi per poligon). Kolom
    `land_cover_analysis.formula_version INTEGER`, `meta JSONB` (`method`, `feature_names`,
    `labels.sources`, `labels.samples_per_class`, `temporal.rules`, `coverage_pct` per tahun = Σ luas
    kelas ÷ luas geodesik poligon), `started_at` — ditambah `ALTER TABLE … ADD COLUMN IF NOT EXISTS`
    di `_ensure_land_cover_tables` (backfill: `computed_at < '2026-09-05'` → 1, sisanya 2).
    `_ensure_*` cuma jalan SEKALI per proses (flag kelas `_land_cover_tables_ready`).
    `save_land_cover_result` & `delete_land_cover_result` dibungkus `conn.transaction()` (koneksi
    autocommit → tanpa ini crash di tengah menyisakan baris `done` tanpa geometri). **Reset
    `running` basi berbasis UMUR** (`reset_stale_land_cover_running`, `LAND_COVER_STALE_RUNNING_MIN`
    = 30 mnt): dipanggil di `lifespan` startup + lazy di `read_land_cover_status` — SENGAJA bukan
    "semua running saat boot" karena `uvicorn` dev lokal memakai DB produksi yang sama (bahaya #1)
    dan bisa mematikan job yang beneran jalan di container produksi. `/status` membawa
    `formula_version` (tersimpan) + `current_formula_version`; `/polygons` membawa
    `land_cover_formula_version`; `/result.meta` ikut `current_formula_version`. Frontend:
    badge "Metode lama (vN)" di `LandCoverPanel` (dari `/status`) & di daftar `TutupanLahanView`
    (bandingkan dengan konstanta `LAND_COVER_FORMULA_VERSION` di `constants/landCover.ts` — **WAJIB
    dinaikkan bersamaan dengan `FORMULA_VERSION` backend**). Menaikkan versi TIDAK otomatis
    menghitung ulang: hasil lama tetap tampil dengan badge, admin hapus lalu jalankan lagi.
    **`POST /analyze` & `DELETE /result` = `Depends(require_admin_role)`** (role `user`/`bps` → 403);
    `LandCoverPanel`/`TutupanLahanView` terima prop `isAdmin` dari `App.tsx` (default false → tombol
    Jalankan/Hapus/Mulai ulang tidak dirender, diganti hint). Test API override
    `app.dependency_overrides[require_admin_role]`. nginx: `DELETE /api/land-cover/result` di zona
    `eta_delete` (10r/m, `map $request_method` → cuma DELETE yang dihitung).
  - **Menu tersendiri "Tutupan Lahan"** (`TutupanLahanView.tsx`, self-contained fetch sendiri lewat
    `authFetch` — pola sama seperti `KompleksKebakaranView.tsx`, TIDAK lewat `useDashboardData`):
    daftar SEMUA poligon KPS+Hutan Adat sekaligus status analisisnya (`GET /api/land-cover/polygons`
    — bulk `LEFT JOIN polygon_metadata ↔ land_cover_analysis`, method
    `list_polygons_with_land_cover_status` di `postgres_store/_land_cover.py`), cari + filter
    Provinsi/Kabupaten/Wilker BPS/Status — client-side; sejak 2026-09-06 **4 `<select>` inline
    selalu tampil** (`.tl-filters` grid 2x2, font kecil `.tl-filter-field`) + link "Reset filter",
    BUKAN lagi tombol "Filter"+popover+pill (buang state `filterOpen`/`activePills`). Kolom daftar
    dipersempit `22rem→18.5rem` + `.tl-row`/`.ledger-search` diperkecil biar peta detail dapat
    ruang. Kelas lama `.tl-filterbar`/`.tl-filter-toggle`/`.tl-filter-popover`/`.tl-filter-pill*`
    dihapus. Test `TutupanLahanView.test.tsx` langsung ubah select (tak ada tombol "Filter" lagi;
    "Reset filter" mengganti pill).
    klik satu baris → detail me-reuse `LandCoverPanel.tsx` apa adanya. Detailnya dua tab
    ("Peta Spasial" default / "Tren Historis", state lokal `tab`, berbagi state `year` yang sama):
    seluruh detail **FULL-BLEED pola Live Map** (2026-09-06, iterasi ke-2): `TutupanLahanView`
    TIDAK lagi merender `.tl-detail-head` block — identitas poligon (`polygonLabel`/`polygonSublabel`),
    tombol "Lihat Detail KPS", "Hapus hasil", badge "Metode lama", dan "← Daftar" (mobile)
    diteruskan sebagai PROP ke `LandCoverPanel` yang merendernya jadi **chrome mengambang**
    (`.lc-chrome` kiri-atas/kanan-atas, `.lc-tabs--float` tengah-atas). `.tl-detail` dapat
    modifier `.tl-detail--stage` (`>=901px`: `position:relative; overflow:hidden; padding:0`);
    `<section class="land-cover-panel--stage">` jadi `position:absolute; inset:0`; `.lc-mapframe--fill`
    / `.lc-trend--fill` juga `inset:0` (tren = panel scroll `bg:#12100e` di atas seluruh area).
    **Full-bleed cuma `>=901px`** (di situ `.tl-body` grid 2 kolom kasih `.tl-detail` tinggi nyata);
    `<=900px` `.tl-body` block → stage kembali aliran block biasa (peta kotak `min(68vh,640px)`,
    chrome jadi block di atasnya). Kontrol kiri (di `.map-left-stack`, `top:6.2rem` biar lolos
    chrome+tab): (1) basemap Satelit/Jalan/Topografi (state `basemap` lokal, ganti URL `<TileLayer>` —
    Live Map sendiri tidak di-reuse, terlalu terkopel ke data hotspot), (2) kartu "Tahun" (slider
    `.lc-range` + prev/next + `.lc-year`), (3) kartu "Tutupan Lahan {year}" = legenda + luas per
    kelas jadi satu (baris `.lc-legendrow` swatch/label/`N ha · N%`, `role="list"` +
    `aria-label="Luas per kelas tahun {year}"` — TEST `LandCoverPanel.test.tsx` mencarinya lewat itu,
    jangan hapus). `<ZoomControl position="bottomright" />` (desktop; mobile pinch). Mobile
    (`useIsMobile`, `<=639px`): kontrol turun jadi blok `.lc-mobilecontrols` di bawah peta. Mock
    `react-leaflet` di `LandCoverPanel.test.tsx` WAJIB ekspor `ZoomControl`. Kelas lama `.lc-mapstage*`
    / `.lc-floatcard` / `.lc-classgrid*` sudah dihapus. TETAP per-poligon (semua data untuk
    `polygonId` terpilih saja).
    tab Tren = grafik
    garis multi-kelas (bukan stacked bar lagi — recharts `LineChart`), tabel Δ (sel ha tebal/persen
    redup bertingkat vertikal), ringkasan teks, tombol "Jalankan Analisis" manual — TIDAK ada tombol
    massal. Dari state `done` tombolnya **"Hapus hasil"** (`DELETE /api/land-cover/result?polygon_id=`
    → `delete_land_cover_result`, 409 kalau job poligon itu beneran sedang jalan) lalu kembali idle —
    BUKAN "Analisis ulang"; `?force=true` tetap ada cuma untuk "Mulai ulang" dari state running basi. Kelas yang tidak pernah punya luas ≥0,5 ha di poligon itu (`_MEANINGFUL_HA` — konstanta
    sama persis di frontend `LandCoverPanel.tsx` dan backend `land_cover_service.py`) disembunyikan
    total dari tabel/grafik/kartu (bukan ditampilkan "0 ha" yang merebut atensi); `_build_summary_text`
    juga pakai ambang yang sama supaya kalimat ringkasan tidak bilang "beralih ke X (+0 ha)" yang
    kontradiktif atau "naik 0 ha" saat perubahan hutan sebenarnya dianggap "relatif stabil".
    `LandCoverPanel` sekarang **cuma** dirender
    di sini (panel penuhnya dicabut dari `KpsDetailView.tsx`, diganti satu baris ringkas
    `.lc-summary-link` yang fetch `GET /api/land-cover/status` lalu buka menu ini via callback
    `onOpenTutupanLahan` dari `App.tsx`, pola sama seperti `onOpenKpsDetail`). URL
    `?view=landcover&polygon=<id>` bisa dibagikan (`App.tsx`). Konstanta warna kelas dipakai bersama
    di `frontend/src/constants/landCover.ts`. Tidak ada scheduler, tidak ada analisis massal. nginx:
    `POST /api/land-cover/analyze` di grup rate-limit `eta_heavy` (10r/m).
- `hotspot_cluster_service.py` — menu "Kompleks Kebakaran": mengelompokkan titik hotspot yang
  berdekatan ruang (~2km) DAN waktu (~48 jam) sekaligus jadi satu "kompleks" (ST-DBSCAN), dipanggil
  dari `GET /api/hotspots/clusters` (preset `sensitivity` ketat/sedang/longgar, bukan eps/min_samples
  mentah). Pasangan tetangga dihitung via self-join `ST_DWithin` di Postgres
  (`postgres_store/_hotspots.py::find_proximity_edges` — sengaja pakai derajat, BUKAN cast
  `::geography`, supaya index GIST di kolom `geom` tetap kepakai), lalu ekspansi klaster murni Python
  stdlib (BFS di `_graph_cluster`) — sengaja TIDAK pakai numpy/scipy/scikit-learn walau itu yang
  dipakai di prototipe awal, supaya `requirements.txt` tidak nambah dependency berat.
- `fire_spread_service.py` & `api/fire_spread.py` — menu "Siaga Rambatan Api": deteksi ancaman kebakaran
  dari luar poligon KPS (perimeter buffer 1 km, 3 km, 5 km) yang berpotensi merambat masuk ke kawasan.
  Menggunakan spatial filter dua tingkat: `ST_DWithin(poly.geometry, obs.geom, max_deg)` (derajat
  memanfaatkan index GIST spasial instan) lalu kalkulasi jarak presisi meter dengan
  `ST_Distance(poly.geometry::geography, obs.geom::geography)`. Menghitung bearing/arah mata angin
  (`degrees(ST_Azimuth(ST_Centroid(poly.geometry), obs.geom))`) dan titik gerbang terdekat batas
  poligon (`ST_ClosestPoint`). Endpoint: `GET /api/fire-spread/summary`, `GET /api/fire-spread/threats`,
  `GET /api/fire-spread/detail`, `GET /api/fire-spread/export.xlsx`.
- `wind_service.py` & `api/wind.py` — grid U/V angin untuk animasi partikel `leaflet-velocity` di
  `WindLayer.tsx` (toggle "Angin", default mati). **Grid & sampel DIPERSEMPIT ke Indonesia+buffer**
  (lat 10..-14, lon 90..146), bukan lagi seluruh dunia (2026-09-22, keputusan user) — versi lama
  cuma 45 titik sampel Open-Meteo untuk SELURUH DUNIA (jarak antar titik 40-45°) supaya hemat kuota,
  tapi Indonesia (±17° lintang × 46° bujur) lebih kecil dari satu sel sampling itu sehingga animasi
  terlihat generik/tidak nyata (cuma interpolasi dari beberapa titik jauh). Sekarang 195 titik sampel
  (spasi ~2° lintang / ~4° bujur, satu panggilan HTTP — Open-Meteo mengizinkan hingga ~1000 lokasi per
  panggilan) diinterpolasi (`weather_service.bilinear_interpolate`, dipakai bersama) ke grid keluaran
  1° (1.425 titik) — pola sama seperti grid Indonesia `weather_service.py`, cuma lebih rapat karena
  animasi partikel butuh detail lokal, bukan cuma satu angka per titik. Cache 1 jam
  (`resolved_cache_dir/wind_data.json`), fallback ke cache basi lalu ke "tenang" (semua nol) kalau
  Open-Meteo gagal. Konsekuensi: peta di luar bbox Indonesia (kalau di-pan/zoom keluar) tidak lagi
  menampilkan animasi angin — dianggap OK karena seluruh app memang berfokus KPS/Hutan Adat Indonesia.

### Atribusi Fungsi Kawasan Hutan (KWSHUTAN_AR_250K Kementerian Kehutanan)

Tiap hotspot & poligon estimasi bekas terbakar Sentinel-2 tahu masuk **fungsi kawasan hutan** yang
mana (Hutan Lindung / HP / HPT / HPK / KSA-KPA / APL, dikelompokkan Konservasi/Lindung/Produksi/
Non-Kawasan Hutan). Dibangun di luar repo langsung di DB (lihat `HANDOFF-fungsi-kawasan-hutan.md`),
BUKAN lewat migrasi app:

- **Tabel referensi DB** (dibuat manual via SQL, tidak ada `_ensure_*` di kode app):
  `ref_kawasan_hutan` + `ref_kawasan_hutan_sub` (geometri detail penuh, ~2 GB, cuma dipakai saat
  join), `hotspot_kawasan_hutan` (lookup `hotspot_id → fungsikws/nama_kawasan/kelompok`),
  `burned_kawasan_hutan` (rincian `s2_burned_area.id × fungsi kawasan → luas_ha`),
  `ref_fungsi_kawasan_label` (`kode numeric → singkatan/fungsi/kelompok`),
  `burned_kemenhut_kawasan_hutan` (luas terbakar resmi × fungsi). Fungsi SQL
  `refresh_kawasan_attribution()` me-refresh lookup (inkremental untuk hotspot, rebuild penuh untuk
  burned S2 + burned Kemenhut) — cron harian 04:15 di host (`docker exec gealgeolgeo-postgis psql
  ... -c "SELECT refresh_kawasan_attribution();"`). **Sekarang juga dipanggil dari app**:
  otomatis di akhir `POST /api/burned-area/refresh-klhk`, dan lewat tombol "Segarkan Atribusi
  Kawasan Hutan" di Pengaturan → `POST /api/burned-area/refresh-kawasan` (admin) →
  `_burned_area.py::refresh_kawasan_attribution()` (guard `self.enabled`; test WAJIB
  monkeypatch method kelas ini — pernah lolos & jalan di DB produksi saat test).
  - **Otoritas kode FUNGSIKWS = renderer resmi layanan ArcGIS Planologi**
    (`.../KWSHUTAN_AR_250K/MapServer/0?f=json` → `drawingInfo.renderer.uniqueValueInfos`), bukan
    tebakan. Handoff awal salah geser (100100 dikira KSA-KPA); dikoreksi 2026-09-01:
    **100100=Hutan Lindung, 100300=HP Tetap, 100400=HPT, 100500=HPK, 100700=APL**, `1002xx`=Konservasi.
    `fungsi_kawasan_kelompok()` diubah dari range prefix ke enumerasi. `refresh` inkremental TIDAK
    menulis ulang `kelompok` baris hotspot lama → kalau mapping berubah lagi, jalankan sekali:
    `UPDATE hotspot_kawasan_hutan SET kelompok = fungsi_kawasan_kelompok(fungsikws);`. Query enrich
    ambil `fungsi`/`singkatan`/`kelompok` dari `ref_fungsi_kawasan_label` live (`COALESCE(lbl.*, hkh.*)`),
    jadi koreksi label langsung kelihatan tanpa refresh.
- **Enrich di request path = LEFT JOIN saja, tanpa operasi spasial baru**:
  `postgres_store/_hotspots.py::read_hotspot_observations()` LEFT JOIN `hotspot_kawasan_hutan` +
  `ref_fungsi_kawasan_label` → `payload["kawasan_hutan"] = {kode, fungsi, singkatan, nama_kawasan,
  kelompok}` (key tidak ada kalau titik di luar semua kawasan). `hotspot_service._hydrate_polygon_metadata`
  meneruskan key top-level itu apa adanya. `postgres_store/_s2_burned_area.py::read_s2_burned_area_for_polygons()`
  & `read_s2_burned_area_overlay()` LEFT JOIN LATERAL `burned_kawasan_hutan` → `kawasan_rincian`
  (list per fungsi) + `kawasan_dominan` (kelompok terluas).
- **`get_hotspots_in_range()` (jalur cluster/Kompleks Kebakaran) sengaja TIDAK di-enrich** — outputnya
  cuma untuk UI klaster, bukan laporan. Tambah LEFT JOIN yang sama kalau nanti masuk PDF/XLSX.
- **Surface backend**: `helper polygon_fields.fungsi_kawasan/nama_kawasan_hutan/kelompok_kawasan`;
  XLSX sheet "Data Hotspot" 3 kolom baru di akhir ("Fungsi Kawasan Hutan", "Nama Kawasan",
  "Kelompok"); PDF `create_detailed_hotspot_rows` kolom "Fungsi Kawasan" (lebar tabel tetap 769pt);
  API peta `_to_map_hotspot` cuma `fungsi_kawasan` + `kelompok` ringkas; `GET /api/burned-area/s2-summary`
  & `s2-overlay` bawa `kawasan_rincian`/`kawasan_dominan`.
- **Surface frontend**: `mapHotspotRecordToDashboardHotspot` (`lib/hotspotDisplay.ts`) memetakan
  jadi `fungsiKawasan/namaKawasan/kelompokKawasan` (ambil dari objek `kawasan_hutan` view=full ATAU
  field datar `fungsi_kawasan`/`kelompok` view=map). Tampil di: popup titik hotspot
  (`HotspotPopupContent.tsx`, dipakai peta utama + peta KpsDetail), popup overlay "Estimasi Bekas
  Terbakar" Sentinel-2 di `HotspotMap.tsx` (baris `kawasan_dominan`), kartu "Segmen Lokasi" di
  `KpsDetailView.tsx`, dan **2 kartu di Matriks Data** (`HotspotMatrix.tsx`): "Titik per Kawasan
  Hutan" (hitung client-side dari hotspot yang ter-filter) + "Luas Kebakaran per Kawasan Hutan"
  (fetch endpoint di bawah, ikut filter provinsi Buku Besar).
- **Luas terbakar resmi × fungsi kawasan**: tabel materialized `burned_kemenhut_kawasan_hutan`
  (`polygon_metadata_id, fungsikws, kelompok, luas_ha`) di-rebuild `refresh_kawasan_attribution()`
  (union geometry `burned_area_summary` per KPS lintas bulan → iris `ref_kawasan_hutan_sub`; jumlah
  pecahan = total resmi 10.056 ha). `GET /api/burned-area/kawasan-summary?province=…` →
  `postgres_store/_burned_area.py::read_burned_area_by_kawasan()` (label live dari
  `ref_fungsi_kawasan_label`). Data resmi tersedia Jan–Jul 2026.
- **Overlay peta**: raster dari layanan ArcGIS resmi Ditjen Planologi Kehutanan
  (`geoportal.planologi.kehutanan.go.id/.../KWSHUTAN_AR_250K/MapServer`, readonly). Layanan tanpa
  WMSServer & tanpa tile cache → `components/KawasanHutanLayer.tsx` = `L.TileLayer` di-extend, hitung
  bbox per-tile (ala `L.TileLayer.WMS`) lalu minta gambarnya. Simbol/warna dari server.
  **Diproksi + di-cache lewat backend kita** (`GET /api/kawasan-hutan/tile`, `app/api/kawasan_hutan.py`,
  2026-09-05) — sebelumnya browser TIAP PENGGUNA menembak `export` ArcGIS LANGSUNG, beban ke server
  pemerintah naik linear dengan jumlah pengguna TANPA saling berbagi cache; sekarang hasil `export`
  disimpan ke disk (`resolved_cache_dir/kawasan_hutan_tiles/`, key = SHA-256 dari parameter query)
  selama 7 hari (`TILE_CACHE_TTL_HOURS`) — semua pengguna berbagi cache ubin yang sama, dan kalau
  ArcGIS lagi lambat/down, cache basi tetap disajikan (header `X-Tile-Cache: stale`) daripada gagal
  total. **Endpoint ini SENGAJA TIDAK digerbang `_read_gate`** (beda dari router baca lain) — Leaflet
  memuatnya lewat `<img src=...>` biasa yang tidak bisa membawa header `Authorization`, jadi kalau
  digerbang akan 401 terus saat `API_REQUIRE_AUTH=true`; aman karena sumbernya sendiri layanan publik
  tanpa autentikasi (tidak ada data ETASENEU yang bocor lewat sini) — pola sama dengan `/api/health` &
  `/api/metrics`. `constants/kawasanHutan.ts` sekarang cuma dipakai untuk salinan legenda (konstanta
  `KAWASAN_HUTAN_MAPSERVER` sudah tidak dipakai frontend, URL aslinya sekarang di
  `kawasan_hutan.py::ARCGIS_EXPORT_URL`). Tombol "Fungsi Kawasan Hutan" di
  `HotspotMap.tsx` **default MATI setiap kali peta dibuka** (mobile & desktop; permintaan user 2026-09-20 —
  sempat default nyala sejak 2026-09-04; TIDAK dipersist, tiap pengguna mulai bersih),
  pane `kawasan-hutan` z360. Saat menyala, isian poligon KPS
  (`batas-kps`) dimatikan (garis batas saja) supaya warna kawasan tidak ketutup tint hijau KPS.
  BUKAN dari file geojson — file KWSHUTAN 1:250k JANGAN ditaruh di `SHP_DIR` (pernah bikin
  `list_preview_layers()` 135 dtk + payload 70 MB + `sync_all()` menulis 30k `polygon_metadata` +
  26k `hotspot_polygon_relation`, sudah di-DELETE) dan JANGAN dicoba di-dissolve/simplify
  (`ST_Union`/`ogr2ogr -simplify` selalu gagal: mixed-dimension, free-hole-to-shell). Raw ada di
  `SHP_DIR/fungsi_kawasan_hutan.geojson.raw` (di luar glob) sebagai arsip user.
  nginx `/api/layers` cache dipangkas 1 jam+SWR24jam → 120 dtk supaya daftar layer yang dihapus
  tidak nyangkut lama di browser/CDN.

### Layer Gambut FEG (Fungsi Ekosistem Gambut 1:250.000)

Data dimuat manual ke DB (BUKAN lewat migrasi app, tidak ada `_ensure_*`, tidak ada `SHP_DIR`) dari
`/data/storage/shp/FEG (Gambut 250k)/FEG.shp` (SSD kedua `/data`, DBF 2022-10-12, WGS84, 11.059 poligon nasional).
Alasan tidak ditaruh di `SHP_DIR`: sama seperti KWSHUTAN, `sync_all()` akan menulis ribuan `polygon_metadata` palsu.

- **`ref_gambut_feg`** — `id, nama_khg, kode_khg, status_khg, kubah_gmbt` (`Kubah Gambut`/`Non Kubah Gambut`),
  `feg_kghltr` (`Indikatif Fungsi Lindung E.G.`/`Indikatif Fungsi Budidaya E.G.`), `geom` MultiPolygon 4326 (GiST),
  plus `luas_ha` (dihitung ulang geodesik — kolom `luas__ha` asli shp bernilai 0 di poligon kecil, JANGAN dipakai) dan
  `fungsi` (`Lindung`/`Budidaya`, turunan dari `feg_kghltr`). Total 24,15 juta ha (Lindung ±12,07 jt, Budidaya ±12,08 jt).
  Geometri sudah divalidasi (`-makevalid`, 0 invalid). Dimuat dengan `ogr2ogr -nlt MULTIPOLYGON -t_srs EPSG:4326`.
- **`polygon_gambut_overlay`** (turunan) — `polygon_metadata_id × kode_khg × fungsi × kubah_gmbt → luas_ha` untuk poligon
  KPS/Hutan Adat AKTIF (1.694 baris, 797 KPS bergambut nasional; 102 di Kalbar). **Statis** — bangun ulang bila
  `polygon_metadata` (sync layer baru) atau `ref_gambut_feg` berubah (58 poligon KPS punya geometri invalid → pakai
  `ST_MakeValid` di dalam query saja, data asli tidak diubah). Pola sama seperti `burned_kawasan_hutan`.
- Cara pakai: hotspot di atas gambut = `ST_Intersects(o.geom, f.geom)` ke `ref_gambut_feg` (tanpa `::geography` supaya GiST
  terpakai). Untuk laporan/strategi: KPS terparah di Ketapang/Kayong Utara/Kubu Raya hampir 100% bergambut (Sunan Bersatu
  100%, Pematang Gadung 98%, Sungai Besar-Ketapang 93%), sedangkan Mio Lestari (Nanga Tayap) tidak.
- Rollback: `DROP TABLE polygon_gambut_overlay; DROP TABLE ref_gambut_feg;` — tidak ada tabel lain yang bergantung.
- **Atribusi di Detail KPS (2026-09-24)** — `postgres_store/_gambut.py::read_gambut_summary(polygon_id)` baca
  `polygon_gambut_overlay` (SATU SELECT ringan, tabel sudah statis di atas — TANPA `_ensure_*`, TANPA operasi spasial
  baru), kembalikan `None` kalau poligon tidak beririsan gambut (mayoritas KPS) atau `{total_ha, by_fungsi, khg[]}`.
  Ditempel sebagai field `gambut` di `PolygonDetail` (`models/polygons.py`) lewat `PolygonService.get_polygon_detail()`
  **dan** `get_polygon_detail_by_agency()` — jadi ikut di `GET /api/polygons/{id}` yang sudah dipakai Detail KPS, TIDAK
  ada endpoint baru. Frontend: `KpsDetailView.tsx` render kartu "Kawasan gambut (FEG)" HANYA kalau `detail.gambut` ada
  (persentase dari `luas_final`, breakdown Lindung/Budidaya).
  **Lapisan peta ditambahkan 2026-09-27** (user berubah pikiran dari keputusan 2026-09-24 di atas — sebelumnya sengaja
  tekstual saja) — `postgres_store/_gambut.py::read_gambut_geometry(polygon_id)` query BARU (beda dari
  `read_gambut_summary` yang cuma baca tabel statis): `ST_Intersection(ST_MakeValid(ref_gambut_feg.geom),
  ST_MakeValid(polygon_metadata.geometry))` per KHG yang beririsan, `ST_SimplifyPreserveTopology` ~55 m (lebih presisi
  dari toleransi mask GEE 110 m karena ini untuk tampilan, bukan keputusan biner), balikan `None` kalau hasil irisan
  bukan Polygon/MultiPolygon (mis. GeometryCollection dari intersection dimensi campur). **Dipanggil HANYA kalau
  `read_gambut_summary` sudah non-None** (`PolygonService._attach_gambut_geometry`) — mayoritas KPS (tidak bergambut)
  tetap secepat sebelumnya, query spasial yang lebih berat ini tidak pernah jalan untuk kasus umum. Field baru
  `gambut.geometry` (FeatureCollection, satu Feature per KHG, properti sama seperti satu entri `khg[]`) — TETAP field
  yang sama `gambut`, bukan endpoint/response terpisah. `KpsDetailView.tsx`: `<GeoJSON>` non-interactive (pola sama
  seperti batas KPS — tanpa popup/klik), warna per `fungsi` (Lindung `#14b8a6` teal, Budidaya `#a16207` coklat), kartu
  teks dapat swatch bulat warna senada di tiap baris breakdown + kalimat "Bentuk kawasan ditampilkan di peta" atau
  "...tidak tersedia" (kalau `geometry` null walau `total_ha`>0). Beda dari pola KWSHUTAN (`KawasanHutanLayer.tsx` +
  `/api/kawasan-hutan/tile`, live proxy raster ArcGIS) — ini vektor dari DB langsung, tidak ada tile cache terpisah.

### Wilayah KPH (KPHP/KPHL) per KPS (2026-12-14)

Kebutuhan user: **"KPS ini masuk KPH apa saja"** — teks saja di Detail KPS. BUKAN atribut hotspot,
BUKAN lapisan peta (keduanya sempat dibahas lalu dibatalkan user). Pola sama seperti gambut FEG.

- **Sumber**: `/data/storage/shp/KPH/KPH.shp` (IGT KPHP/KPHL, DBF 2024-12-29, "Sumber Data Kawasan Hutan
  per Juli 2024", WGS84, 205.328 poligon pecahan = 524 unit). **Tidak memuat KPHK** (konservasi) dan
  **tidak memuat wilayah Perum Perhutani** — jadi ±1.550 KPS di Jawa (skema KKP/KKPP/PKK 100%) dan
  Kemitraan Konservasi memang tidak punya KPH. Kolom `ORGANISASI` NULL di ±40 rb fitur (mis. Papua
  Barat Daya) → `nama_kph` NULL, tampilan pakai `unit_kph` (`NAMOBJ`). Layanan ArcGIS Planologi
  `KPHP_KPHL`/`KPHK_AR_250K` cuma bisa `export` gambar — `query`/`identify` ditolak, vektornya tidak
  bisa diunduh.
- **`polygon_kph_overlay`** (dimuat manual, TANPA `_ensure_*`, TANPA `ref_kph` di DB) —
  `polygon_metadata_id, jenis_kph, nama_kph (NULL boleh), unit_kph, luas_ha, persen`, indeks di
  `polygon_metadata_id`. Dihitung DI LUAR DB dengan geopandas oleh `backend/build_kph_overlay.py`
  (langkah lengkap di docstring-nya), luas di ESRI:54034. Menyimpan SEMUA irisan > 0 (7.985 baris /
  7.461 poligon saat dibangun); irisan tepi (median 0,003 ha, beda skala batas) disaring saat baca:
  tampil kalau `persen >= 1 OR luas_ha >= 1` (`KPH_MIN_PERSEN`/`KPH_MIN_HA`). Hasil: 7.332 dari
  9.232 KPS aktif + 106 Hutan Adat punya KPH; 356 poligon di 2 KPH, 16 di 3.
  **Statis — bangun ulang bila data PS/Hutan Adat di `SHP_DIR` (sync membuat `polygon_metadata.id`
  baru) atau shp KPH diganti.** Rollback: `DROP TABLE polygon_kph_overlay;`.
- **Backend**: `postgres_store/_kph.py::read_kph_summary(id)` → list unit atau `None`; ditempel
  sebagai field `kph` di `PolygonDetail` lewat `get_polygon_detail()` **dan**
  `get_polygon_detail_by_agency()` — ikut `GET /api/polygons/{id}`, tidak ada endpoint baru.
- **Frontend**: `KpsDetailView.tsx` kartu "Wilayah KPH" (pola kartu gambut, tanpa warna) HANYA kalau
  `detail.kph` ada — KPS di luar KPH: kartu tidak dirender (permintaan user, bukan teks "tidak ada").

### Lapisan Asap (2026-09-20) — citra satelit + prakiraan PM2.5

Dua lapisan OPSIONAL, **semua MATI di awal**, tanpa API key, tanpa menyentuh DB. Dipasang di SEMUA peta yang relevan:
Live Map (`HotspotMap` — tumpukan kiri desktop + `MapSheet` mobile), Detail KPS, Kompleks Kebakaran, Siaga Rambatan Api
(TIDAK di Tutupan Lahan / Cek Titik: asap tidak relevan di sana). Satu kontrol bersama `SmokeControl.tsx` (tombol "Asap",
`aria-label="Lapisan asap"`) + `SmokeMapLayers` (di dalam `<MapContainer>`) + hook `useSmokeLayers` (state LOKAL per peta,
tidak di-persist) + fungsi murni `lib/smoke.ts`.

- **Citra satelit (NASA GIBS WMTS, true color VIIRS)** — pengamatan harian (hari UTC), tertutup awan, tanpa nilai angka.
  Diproksi + di-cache backend: `GET /api/smoke/imagery/{layer}/{date}/{z}/{x}/{y}` (`app/api/smoke.py::tile_router`,
  cache `resolved_cache_dir/smoke/*.tile` (JPEG utuh ATAU PNG, dibedakan lewat magic bytes): 1 jam untuk hari ini, 24 jam lainnya, prune >3 hari, cache basi disajikan saat
  GIBS down, ubin 404 GIBS → PNG transparan). **Sengaja TIDAK digerbang `_read_gate`** (Leaflet memuat via `<img src>` tanpa
  header Authorization — alasan sama dengan `/api/kawasan-hutan/tile`). Whitelist layer (`smoke_service.IMAGERY_LAYERS`,
  3 VIIRS) + validasi tanggal (maks 30 hari lalu) + zoom ≤ 9 (TileMatrixSet `GoogleMapsCompatible_Level9`, di atasnya
  diperbesar Leaflet) supaya endpoint bukan proxy terbuka. Tidak ada layer bernama "smoke" di GIBS — asap dilihat lewat true
  color. Pane `smoke-imagery` z250.
  **Piksel "tanpa data" GIBS = HITAM PEKAT dalam JPEG (bukan transparan)** — area yang belum dilewati satelit hari itu.
  Tanpa penanganan ubin itu menutupi seluruh peta (bug nyata 2026-09-20 siang: Indonesia tertutup hitam karena citra
  hari ini belum merekam Indonesia; hanya jalur sempit di Pasifik yang sudah ada). Karena itu
  `smoke_service.make_nodata_transparent()` (Pillow, ambang kanal ≤10) mengubahnya jadi PNG beralpha; ubin tanpa piksel
  kosong dikembalikan apa adanya (JPEG). Frontend menumpuk **"Hari ini" di atas citra kemarin** (`zIndex` 2 vs 1) supaya celah
  hari ini menampilkan kemarin; memilih "Kemarin" hanya menampilkan kemarin. `Pillow` sekarang eksplisit di
  `requirements.txt` (sebelumnya cuma dependency turunan reportlab/weasyprint/matplotlib).
- **Prakiraan PM2.5 (CAMS via Open-Meteo Air Quality)** — model global, per jam, 72 jam. `GET /api/smoke/pm25?offset_hours=0..48`
  (digerbang `_read_gate`, lewat `authFetch`). Grid **1,5° = 462 titik** (`smoke_service.GRID_POINTS`, lat 7.5→-12, lon 94→142;
  resolusi ±165 km — CAMS sendiri ~0,4°, jadi INDIKATIF regional, bukan skala kecamatan). Satu "kubus" 72 jam × 462 sel
  di-cache 3 jam (`smoke_pm25_cube.json`), semua `offset_hours` dilayani dari kubus yang sama (jangan tembak Open-Meteo per
  permintaan: batas gratis 10.000 panggilan/hari BERSAMA lapisan angin/cuaca; ±5 batch × 462 titik per refresh). Cache basi
  disajikan bila upstream gagal. Frontend menginterpolasi bilinear di ruang Mercator ke `L.imageOverlay` (data-URI PNG; CSP
  `img-src` sudah mengizinkan `data:`). Warna & ambang mengikuti kategori BMKG (Baik ≤15,5 … Berbahaya >250,4). Pane `smoke-pm25` z260.
- Nilai model bisa meleset dari pengamatan (mis. puncak per jam ratusan µg/m³) — cocokkan dengan BMKG
  (`bmkg.go.id/kualitas-udara/pm25`, hanya pengamatan stasiun) sebelum dijadikan angka resmi.
- Tes: `backend/app/tests/test_smoke_api.py` (tanpa jaringan/DB; upstream di-monkeypatch), `frontend/src/test/smoke.test.ts`,
  `SmokeControl.test.tsx`, `SmokeLayers.test.tsx` (pakai Leaflet ASLI di jsdom), `MapSheet.test.tsx`.
  Kalau menambah peta baru: pasang `useSmokeLayers` + `<SmokeControl className="smoke-control--…">` (beri posisi di
  index.css di sudut yang kosong) + `<SmokeMapLayers>` di dalam MapContainer.

## Hotspot ↔ Poligon: relasi, ringkasan, dan kontrak (audit 2026-10-21)

Dokumen lengkap (peta alur, akar masalah, kontrak, validasi, rencana deploy/rollback):
`docs/hotspot-polygon-contract.md`. Yang wajib diingat:

- **"Di dalam poligon" = `ST_Covers(analysis_geometry, obs.geom)`** atas poligon AKTIF, di SATU tempat:
  `postgres_store/_hotspot_match.py` (`pairs_cte_sql`). `analysis_geometry` = geometri sumber bila valid, kalau tidak
  `ST_CollectionExtract(ST_MakeValid(...), 3)`; geometri sumber tidak pernah diubah (58 poligon aktif punya
  self-intersection). **Jangan** menulis join spasial hotspot↔poligon baru di tempat lain.
- **`hotspot_observations.layer_key` = label saat ingest** (layer pemuat titik waktu itu, atau `perimeter_threat` — baru
  ada sejak 4 Sep 2026), BUKAN fakta spasial. Jangan dipakai sebagai syarat join ke poligon. Lonjakan hotspot Sep 2026
  (±10×) terutama berasal dari `perimeter_threat` (zona penyangga ≤5 km); hotspot di dalam poligon hanya ±2×.
- **Relasi** (`hotspot_polygon_relation`) dibentuk di DATABASE lewat `reconcile_hotspot_polygon_relations` (idempoten,
  `ON CONFLICT`, jendela waktu, `dry_run`), dipanggil dari ingest (`HotspotService._persist_filtered_hotspots`), sesudah
  sinkron GeoJSON (`intersect_hotspots_for_layer`), dan refresh penuh. Jalur lama (cari id poligon dari metadata dict
  hotspot dengan cache per layer yang hanya diisi indeks hotspot PERTAMA) cuma menghasilkan ~5% relasi — jangan dihidupkan lagi.
- **Ringkasan** (`polygon_hotspot_summary`): satu poligon aktif per tahun **Asia/Jakarta**, `hotspot_count` = observasi
  unik; `sources`/`satellites` = DAFTAR nilai berbeda (bukan jumlah). Dihitung langsung dari geometri (bukan dari
  relasi), DELETE+INSERT atomik dengan advisory lock. Tabel ini saat ini TIDAK punya pembaca di aplikasi (hanya endpoint refresh).
- **Titik di >1 poligon** (122 dari 93.415) dicatat di semua poligon; hitungan per poligon JANGAN dijumlahkan menjadi total
  regional (93.537 pasangan vs 93.415 titik unik).
- **Konsumen tabel relasi**: `kps_catalog_service` (statistik/filter hotspot 30 hari), `telegram_bot_service`
  (`hotspot_count_today`), `run_gee_august_analysis.py`. Sebelum relasi direkonsiliasi di produksi angkanya jauh di bawah
  kenyataan (mis. KPS terdampak 30 hari: 46 vs 1.603 spasial). Konsumen spasial langsung (tidak terpengaruh): Peringatan Dini,
  notifikasi, rambatan api, klaster, peta.
- **Kegagalan persistensi TIDAK boleh ditelan**: `fetch_filtered_hotspots` mengembalikan `persistence: {ok}`; scheduler menandai
  siklus `success=false` bila `ok=false` (metrik Prometheus yang ada ikut menangkap). Handler error FIRMS memakai `layer.get("name")`
  — `layer` adalah `dict` (`layer.name` pernah menggagalkan seluruh siklus sinkron, 19 Okt 2026).
- **Endpoint admin**: `GET /api/hotspot-relations/integrity` (baca-saja), `POST /api/hotspot-relations/reconcile`
  (`dry_run=true` BAWAAN), `POST /api/polygon-hotspot-summary/refresh` (menulis; sekarang = relasi lengkap lalu ringkasan penuh).
  `prune_orphan_relations` (`dry_run=True` bawaan) sengaja TIDAK punya endpoint.
- **Belum diterapkan di produksi** (per 2026-10-21): relasi masih 5,19% lengkap, ada 26.006 relasi yatim (asal belum
  diketahui, tidak ada FK ke observasi). Rencana: `backend/sql/migrations/2026-10-21_hotspot_relation_integrity.sql`.
- Validasi baca-saja: `backend/validate_hotspot_relations.py` (`VALIDATE_DATABASE_URL`, sengaja bukan `DATABASE_URL`).

## ⚠️ Bahaya #2: GEE sudah digantikan data Kementerian Kehutanan untuk luas bekas terbakar

Google Earth Engine (MODIS/VIIRS) BUKAN lagi sumber data luas terbakar. Sumber resmi sekarang: file
GeoJSON Kementerian Kehutanan "Areal Kebakaran Hutan dan Lahan" yang di-SFTP admin ke
`KLHK_BURNED_AREA_DIR` (nama env sengaja tidak ikut di-rename), lalu di-refresh manual lewat
`POST /api/burned-area/refresh-klhk`. `burned_area_scheduler_enabled`
default **False** karena rekap Kementerian Kehutanan terbit tidak dengan jadwal tetap (beda dari citra satelit
bulanan). Jangan asumsikan kredensial GEE perlu dikonfigurasi — kode GEE lama masih ada tapi tidak
dipanggil otomatis.

Konsekuensi teknis: `ijson` (di `requirements.txt`) dipakai untuk streaming-parse file Kementerian
Kehutanan yang bisa ratusan MB tanpa load penuh ke memori. **`ijson` mengembalikan `Decimal` untuk angka** — kalau
serialize geometry hasil parsingnya ke JSON, wajib `json.dumps(geom, default=float)` (lihat contoh di
`postgres_store/_burned_area.py`), atau akan error `Object of type Decimal is not JSON serializable`.

## Frontend (`frontend/src/`)

```
components/   HotspotMap.tsx (peta Leaflet. Pane: `batas-kps` z400 non-interaktif;
              `kps-interaktif` z420 dipakai BERSAMA polygon bekas terbakar + titik
              hotspot supaya polygon tetap bisa diklik. Titik hotspot dipaksa
              `bringToFront()` tiap render. KONSEKUENSI: `<Popup>` di dalam pane itu
              mewarisi pane z420 dan ketutup marker -> WAJIB `pane="popupPane"` di tiap
              `<Popup>` hotspot, kalau tidak tombol di dalamnya tidak bisa diklik.
              Batas KPS TETAP non-interaktif; info poligon saat diklik ditangani
              `PolygonInfoLayer.tsx` = `useMapEvents({click})` + uji titik-dalam-poligon
              sisi klien (`lib/polygonHit.ts`) atas geojson layer yang termuat, lalu
              satu popup gabungan (layer apa + lembaga/skema/wilayah). Aman karena klik
              hotspot/bekas-terbakar sudah `DomEvent.stop` lewat bindPopup -> map click
              tidak fire -- TAPI cuma untuk hit pas di geometri. `preferCanvas` + titik
              radius 7 -> uji-klik canvas = `radius + renderer.options.tolerance`; renderer
              pane default `tolerance` 0 = target tap ~8px, meleset dikit di HP -> lolos ke
              `PolygonInfoLayer`, muncul popup "Poligon di titik ini" bukan popup hotspot.
              FIX: (1) satu `L.canvas({ pane:"kps-interaktif", tolerance:18 })` dipakai
              bareng SEMUA layer api di pane itu (dua `<GeoJSON>` bekas terbakar via spread
              `{...fireRendererProp}` karena react-leaflet tak mengetik `renderer`, plus
              `pointToLayer` circleMarker & `<CircleMarker>` hotspot) -- target tap ~25px;
              (2) `PolygonInfoLayer` terima prop `hotspots` -> kalau tap dalam 30px dari
              titik mana pun, popup poligon TIDAK ditampilkan (return lebih dulu). Wajib
              SATU canvas: canvas terpisah bikin yang atas menelan klik yang bawah. Sama di
              `KpsDetailView.tsx`. Kalau overlay Fungsi Kawasan Hutan nyala, fungsi kawasan di
              titik itu ikut (fetch `GET /api/burned-area/kawasan-at?lat=&lon=` ->
              `_burned_area.py::read_kawasan_at_point`, `ST_Contains` ke `ref_kawasan_hutan_sub`)),
              HotspotMatrix.tsx ("Matriks Data" — header `.matrix-header-actions`
              flex-end supaya tombol yang wrap ke baris baru rata kanan bukan nempel
              kiri sendirian; 3 tombol ekspor lama (XLSX/PDF/Unduh GeoJSON) digabung
              satu dropdown `.matrix-export-menu` [2026-09-05, keputusan user: header
              boros ruang] — item dropdown SENGAJA tetap `role="button"` bawaan
              (BUKAN `role="menu"`/`role="menuitem"` ala ARIA APG) karena tidak
              mengimplementasikan navigasi panah/roving-tabindex penuh, jadi
              menyandang `role="menu"` setengah jalan lebih menyesatkan pembaca
              teknologi bantu daripada popover polos; tutup via klik-luar/`Escape`
              (`useRef` + listener `mousedown`/`keydown`). `.matrix-toolbar` diubah
              dari `grid-template-columns: repeat(4, 1fr)` TETAP (6 field tapi kolom
              dipatok 4 di lebar apa pun → baris kedua nyisa 2 kolom kosong, makin
              mencolok di layar lebar) ke `repeat(auto-fit, minmax(160px, 1fr))` —
              6 field muat satu baris kalau ruang cukup, tanpa breakpoint manual per
              resolusi. Test `getByRole("button", {name:...})` di
              HotspotMap.test.tsx & HotspotMatrix.test.tsx WAJIB buka dropdown
              (`getByRole("button", {name: /^Ekspor$/})`) dulu sebelum mengklik
              "Ekspor XLSX"/"Ekspor PDF" — sudah bukan tombol langsung di header),
              KpsDetailView.tsx,
              KompleksKebakaranView.tsx ("Kompleks Kebakaran" — peta+daftar klaster
              hotspot ST-DBSCAN, self-contained fetch sendiri lewat lib/api.ts, TIDAK
              lewat useDashboardData), EarlyWarningView.tsx ("Peringatan Dini" —
              rekap FTRI/re-burn/zona perambatan per KPS, fetch sendiri ke
              `/api/early-warning/*`, TIDAK lewat useDashboardData; **satu-satunya
              view yang 100% inline `style={{...}}`, bukan kelas index.css** seperti
              view lain — kalau menambah section baru di sini pertimbangkan pindah ke
              kelas CSS supaya tidak makin menyimpang. Kartu KPI dibuat
              `display:flex; flexDirection:column; height:"100%"` + baris
              detail/badge terakhir `marginTop:"auto"` supaya kartu tetap sejajar
              biar isi baris terakhirnya beda panjang [2026-09-05]. **Kartu KPI
              = SATU-SATUNYA selector, 3 TINGKAT AKSI (2026-09-05, redesain
              ke-3)**: v1 4 kartu+5 tab → v2 5 kartu berbasis rentang waktu
              (buang sumbu "status rekap" → pindah ke badge kolom tabel) →
              **v3 (sekarang)**: 5 kartu waktu terasa redundan ("Mereda
              Kemarin" & "Aktif 7 Hari" bikin user bingung mana yang harus
              reaksi cepat). Sekarang `bucket: TimeBucket` =
              `"today" | "receding" | "inactive" | "total"`, dinamai berdasar
              STATUS HOTSPOT — SENGAJA hindari kata "api" (1 titik panas belum
              tentu kebakaran): `today`="Ada Hotspot Hari Ini",
              `receding`="Hotspot Mereda" (gabungan "aktif kemarin" + "aktif
              2-7 hari"), `inactive`="Tidak Ada Hotspot" (0 hotspot 7 hari).
              `bucket === "total"` masih ada di tipe & `BUCKET_FETCH` tapi
              TIDAK ada UI-nya (tautan "Total 2026" dihapus 2026-09-05 — cukup
              search+filter); `bucketCounts.total` tetap dihitung untuk rumus
              `receding`. **PARTISI PERSIS**
              (`today + receding + inactive = total`):
              `today`=`h_today>0`; `inactive`=`h_today=0 DAN h_7d=0 DAN
              h_bulan=0` ("Tidak Ada Hotspot" harus benar-benar bersih —
              hari ini, 7 hari, DAN bulan berjalan); `receding`=sisanya
              (`h_today=0` tapi ada di 7 hari ATAU bulan berjalan).
              `BUCKET_FETCH`: `receding` fetch `burned_clear_today` +
              `early_warning_all`, `inactive` fetch `burned_padam_total` +
              `early_warning_all` → `loadItems()` saring di klien ke partisi
              persis di atas (pakai `hotspots_today/7d/month`), flatten, dedup
              by id. Backend `burned_padam_total` (LIST **dan** SUMMARY)
              sekarang `h_today=0 DAN h_7d=0 DAN h_bulan=0` (dulu list-nya cuma
              `h_today=0 DAN h_bulan=0` → KPS aktif akhir bulan lalu bocor
              masuk). `get_summary_metrics` query EW dapat kolom baru
              `ew_truly_inactive` (`h_today=0 AND h_7d=0 AND h_month=0`) →
              `early_warning_stats.truly_inactive`. `bucketCounts`:
              `inactive = burned.padam_total + ew.truly_inactive`,
              `receding = total - today - inactive`.
              Pembeda ber-rekap/belum-rekap TIDAK lagi jadi kolom badge
              terpisah (sempat ada "Bekas Terbakar Kemenhut" Ada/Belum Ada —
              redundan dengan kolom luas yang sudah ada, dua-duanya dari
              `total_burned_ha`). Kolom **"Luas Terbakar Tercatat"** sekarang
              menampilkan `N ha` kalau `>0`, atau teks redup *"Belum tercatat"*
              kalau 0 (bukan "-" lagi) — "Belum tercatat" BUKAN berarti tidak
              terbakar, cuma belum masuk catatan luas resmi Kemenhut. Kartu
              "Ada Hotspot Hari Ini" tetap bawa rincian "N luasnya sudah
              tercatat / N belum tercatat". Tombol ekspor mengunduh
              **1 file per kategori** dari `currentCategories` (2 file untuk
              kebanyakan bucket, 4 untuk `receding`) — endpoint backend cuma
              terima satu kategori per panggilan.
              Filter Zona Perambatan cuma tampil saat `bucket==="today"`
              (zone_code KPS belum-rekap selalu `"new_2026"`, tidak match opsi
              manapun). Kolom "HS Agt" → **`HS {namaBulanIni}`** (mis. "HS
              September") — nama bulan di-derive dari tanggal sekarang (WIB)
              via `toLocaleString("id-ID", {month:"long"})`, otomatis ganti
              tiap ganti bulan; datanya `DATE_TRUNC('month', NOW())` (bulan
              berjalan). **Cap "Status per <tanggal> WIB" (`snapshotLabel`,
              waktu klien) + kalimat "tiap KPS masuk tepat satu kategori"** di
              atas deret 3 kartu — menegaskan angka kartu itu POTRET hari ini,
              bukan akumulasi historis (189+498+1188 = 1875 = Total, partisi
              tanpa tumpang tindih). **Kolom tabel "Status & Zona Perambatan" →
              "Keterangan"**: kalau baris `hotspots_today > 0` tampil
              `status_label` backend (info Zona Perambatan) seperti dulu; kalau
              `= 0` (kartu "Hotspot Mereda" / "Tidak Ada Hotspot", atau baris
              non-aktif di "Total") tampil `describeLastDetection(latest_hotspot_at)`
              — "Mereda — titik panas terakhir N hari lalu" / "Tidak aktif —
              terakhir N hari lalu" / "terakhir <bln thn>" untuk >45 hari — itu
              yang menjelaskan kenapa KPS masuk kartu yang diklik. Catatan
              konsolidasi lama (4 kartu+tab
              → 5 kartu berbasis `category`) sudah digantikan seluruhnya oleh
              paragraf ini. **Kolom "Kekuatan Sinyal" (2026-09-05)**: supaya
              user yakin datanya, `get_kps_analysis_list` (early_warning_service.py)
              menambah 3 agregat 7 hari di CTE `polygon_hotspots` —
              `frp_max_7d` (`MAX((raw_payload->>'frp')::float)` — FRP di
              `raw_payload`, BUKAN kolom tersendiri), `detected_days_7d`
              (`COUNT(DISTINCT DATE_TRUNC('day', ...))`, window `INTERVAL '6
              days'` supaya maks 7), `satellites_7d` (`COUNT(DISTINCT
              NULLIF(satellite,''))`). Ditampilkan sebagai satu sel
              "FRP N MW (Tinggi/Sedang/Rendah) · N/7 hari · N satelit" —
              ambang FRP >30/10-30/<10 MW (ini BUKAN ambang kartu statistik peta
              utama — kartu itu sekarang mengelompokkan per KONFIDEN, lihat
              bagian "Ringkasan" di bawah). Ini INFORMASI keandalan, TIDAK memfilter
              (FRP rendah ≠ palsu; gambut membara sering FRP kecil). Ada juga
              opsi sort "FRP Tertinggi". "Sinkron terakhir NASA FIRMS" ikut
              di baris "📅 Status per <tanggal> WIB" di atas 3 kartu (banner
              "Sumber data" panjang dihapus 2026-09-05) — `loadSyncInfo()`
              fetch `/api/scheduler/metrics` (best-effort, gagal → baris
              tampil tanpa timestamp). **Filter Balai PS** (`selectedBps`,
              client-side seperti `selectedZone`; opsi dari `wilker_bps` baris
              termuat) disembunyikan untuk role `bps` (sudah dikunci ke satu
              wilker). Kolom tabel "Wilayah (Kab, Prov)" → "Wilayah & Balai PS"
              (baris ke-3 🏛️ `wilker_bps`). FilterPanel.tsx, SidebarNav.tsx (satu area gulir
              di `.side-rail`; menu Pengaturan menampilkan info akun untuk semua role,
              prop `isAdmin` → role user hanya tidak melihat tombol Sync/Prewarm),
              SiagaRambatanApiView.tsx ("Siaga Rambatan Api" — visualisasi perimeter buffer 1/3/5 km
              luar poligon KPS, panah vektor perambatan api, titik gerbang batas terdekat, filter rentang
              waktu 24h/48h/72h/7d, kartu KPI tingkat ancaman Bahaya/Waspada/Pantau, ekspor Excel),
              BurnedAreaCard.tsx, WeatherOverlay.tsx, dll.
              PETA LIVE — MOBILE vs DESKTOP DIVERGEN: `HotspotMap.tsx` pakai
              `hooks/useIsMobile.ts` (matchMedia `<=639px`). Di desktop kontrol
              tetap mengambang (`.map-legend`, `.locate-btn`, `.burned-control`,
              `.basemap-switcher`, `<ZoomControl>`) — di mobile SEMUA itu TIDAK
              dirender, diganti `MapControls.tsx` (kolom FAB kanan-bawah: zoom
              +/- via instance peta dari `ref` MapContainer, + lokasi-saya) dan
              `MapSheet.tsx` (bottom sheet 3-detent peek/half/full berisi
              Lapisan+Basemap+Legenda+Ringkasan). "Ringkasan" di sheet menghitung
              ulang T/S/R + per-satelit dari prop `hotspots` dengan algoritma
              IDENTIK `App.tsx::dynamicConfidenceStats` — keduanya mengelompokkan
              Tinggi/Sedang/Rendah lewat `getConfidenceCategory` (`lib/hotspotDisplay.ts`,
              konfiden VIIRS h/n/l atau MODIS %), BUKAN FRP. Kalau logika/ambang
              konfiden diubah, ubah di satu tempat (`getConfidenceCategory`) + cek
              normalisasi nama satelit di kedua file.
              Panel statistik + `.stats-sheet-toggle` + `.ui-toggle-btn` milik
              App.tsx disembunyikan via CSS di `@media (max-width:639px)`
              (`.workspace-stage--map ...`) supaya tidak ada dua sheet.
              **"Sembunyikan UI" (`.ui-toggle-btn`, state `showPanels` di App.tsx,
              2026-09-05)**: dulu cuma menyembunyikan kartu statistik App.tsx
              sendiri (`panels-toggle-layer`) — kontrol milik `HotspotMap.tsx`
              (legenda, lokasi-saya, bekas terbakar, basemap, zoom, timeline)
              TIDAK ikut, jadi tombol "Sembunyikan UI" tidak benar-benar
              menyembunyikan semua UI. Sekarang `App.tsx` meneruskan
              `showChrome={showPanels}` ke `<HotspotMap>` (desktop/tablet saja,
              default `true` supaya pemakai lama tanpa prop ini tidak berubah)
              dan tiap kontrol itu di-AND dengan `showChrome` pada kondisi
              `!isMobile` yang sudah ada — TIDAK unmount permanen, cuma ikut
              gerbang yang sama, jadi state internalnya (mis. `mapStyle`,
              `showBurnedArea`) tidak hilang saat disembunyikan lalu ditampilkan
              lagi. Tombol × di header kartu statistik (`stats-panel-close`)
              dulu punya state SENDIRI (`statsPanelClosed`, lepas dari
              `showPanels`) — dua kontrol berbeda menutup panel yang sama
              dengan kombinasi state yang bisa saling bertentangan ("double
              action"). Sekarang × cuma memanggil `setShowPanels(false)`, sama
              persis dengan tombol global; tombol "reopen" (`stats-panel-reopen`)
              dihapus karena sudah berlebih dengan "Tampilkan UI".
              **Bel notifikasi TIDAK boleh dobel di `panels-toggle-layer` (bug nyata 2026-09-22)**:
              `App.tsx` merender `notificationElement` (dari `useNotifications`) di TIGA tempat —
              `SidebarNav` (`notificationSlot`, selalu tampil di `.side-rail`), header mobile
              non-map (`activeView !== "map"`), DAN baris `panels-toggle-layer` peta bareng
              `.stats-sheet-toggle` (LIVE MAP). Yang ketiga dulu TIDAK digerbang `isMobile`, jadi di
              desktop/tablet (`.side-rail` selalu terlihat dari 640px ke atas, cuma off-canvas di
              bawah 639px — lihat breakpoint sama di `hooks/useIsMobile.ts`) dua bel tampil
              berdampingan (satu di brand sidebar, satu mengambang di atas peta). Sekarang
              `App.tsx` panggil `useIsMobile()` dan bel di `panels-toggle-layer` di-gate
              `{isMobile ? notificationElement : null}` — bel itu memang cuma perlu di mobile
              (tempat sidebar tersembunyi di balik hamburger); `.stats-sheet-toggle` di
              sebelahnya sendiri sudah `display:none` di ATAS 639px lewat aturan CSS terpisah
              (komentarnya: "panel statistik sudah tampil permanen"). Test regresi:
              `App.test.tsx` "renders the frontend shell heading" — `getAllByLabelText(/^Notifikasi
              Hotspot/i).length` harus `1`.
              **Skala peta = rasio kartografi ("1:250.000"), bukan lagi bar jarak** (`<ScaleControl>`
              react-leaflet dilepas 2026-09-22, keputusan user — lebih familiar buat konteks
              pemetaan kehutanan, mis. peta KWSHUTAN_AR_250K resmi yang namanya sendiri pakai skala
              1:250.000). `components/MapScaleRatio.tsx`: kontrol Leaflet imperatif (`L.Control` +
              `L.DomUtil`, pola sama seperti `WindLayer.tsx` — manipulasi `L.Map` asli lewat
              `useMap()`, DI LUAR jangkauan mock `react-leaflet` ringan, jadi WAJIB di-mock no-op di
              test yang me-render peta: `vi.mock("../components/MapScaleRatio", () => ({
              MapScaleRatio: () => null }))`, pola sama seperti `KawasanHutanLayer`). Rumus &
              pembulatan "rapi" (deret 1-2-2,5-5-10 × 10ⁿ, spt skala peta cetak) ada di
              `lib/mapScale.ts` (diuji terpisah tanpa Leaflet, `test/mapScale.test.ts`) — resolusi
              Web Mercator di lintang tengah peta (`EARTH_CIRCUMFERENCE_M * cos(lat) / 2^(zoom+8)`)
              dibagi ukuran piksel layar standar OGC 0,28 mm. Dipakai di `HotspotMap.tsx`
              (bottomleft) & `KompleksKebakaranView.tsx` (bottomright); styling dark theme di
              `.map-frame .map-scale-ratio` / `.kompleks-map .map-scale-ratio` (index.css).
              **Pemutar waktu "Timeline"** (toggle default mati; desktop di deret
              `burned-control`, mobile baris di `MapSheet` via prop
              `onToggleTimeline`): `hooks/useHotspotTimeline.ts` + fungsi murni
              `lib/hotspotTimeline.ts` (bucketing granularitas otomatis 1j/3j/1h
              ≤120 frame, `opacityForBucket` kumulatif-berpudar, label WIB) —
              loop `setInterval` `TICK_MS/speed`, kecepatan 1/2/4×. Daftar marker
              diekstrak ke `HotspotMarkersLayer` (`React.memo`) — playback TIDAK
              me-render ulang list: `useEffect` driver menata style tiap marker
              imperatif lewat `markerRefs` (`Map<id, L.CircleMarker|L.Marker>`,
              diisi callback-ref) → `applyMarkerOpacity` (`lib/leafletMarkerOpacity.ts`,
              setStyle/setOpacity + `interactive=false` untuk titik "masa depan").
              Bar kontrol `HotspotTimelineControl.tsx` (histogram-scrubber +
              `<input type=range>` a11y, props-only — tidak tahu soal Leaflet)
              dirender di `.map-frame` DI LUAR `<MapContainer>`. Murni
              client-side atas `hotspots` termuat; tak ada endpoint/persist.
              `openKpsDetail` di `App.tsx` di-`useCallback` demi memo ini. Mock
              `CircleMarker`/`Marker` di HotspotMap.test.tsx WAJIB `forwardRef`.
              **Dipakai juga di `KpsDetailView.tsx` (2026-09-05)** — hook,
              `applyMarkerOpacity`, dan `HotspotTimelineControl` yang SAMA PERSIS
              diimpor ulang (bukan diduplikasi) atas `kpsHotspots` (hotspot milik
              satu KPS, sudah difilter rentang tanggal halaman itu); daftar marker
              diekstrak ke `KpsHotspotMarkersLayer` (pola sama `HotspotMarkersLayer`
              — cuma `CircleMarker`, tidak ada varian ikon FRP tinggi). Beda dari
              peta utama: kotak petanya kecil (`.kps-detail-map`, `min-height:20rem`,
              `overflow:hidden`) tanpa legenda/panel statistik yang perlu dijepit,
              jadi tombol toggle (`.kps-detail-timeline-toggle`, pojok kanan-atas
              kotak peta) dan `.kps-detail-map .timeline-control` (override
              `left/right/bottom/max-width` — BUKAN pakai `left:17rem;right:20rem`
              punya peta utama yang mengasumsikan viewport lebar) diposisikan
              mengambang sendiri di dalam kotak itu, bukan reuse tata letak
              `.map-left-stack`. Mock `CircleMarker` di KpsDetailView.test.tsx
              WAJIB `forwardRef` juga. Peta detail ini punya peralihan basemap
              sendiri (state lokal `mapStyle: "dark" | "satellite"`, tombol
              `.basemap-switcher.kps-detail-basemap-switcher` ditumpuk di
              bawah kontrol zoom kiri-atas): "satellite" pakai Google Maps
              hybrid `mt{s}.google.com/vt/lyrs=y` — URL & pola SAMA dengan
              `HotspotMap.tsx` / `KompleksKebakaranView.tsx` (kalau diganti,
              ganti di tiga tempat).
              **Tata letak kontrol melayang (desktop, dirombak 2026-09-05)**: kolom
              kiri dulunya 4 elemen `position:absolute` INDEPENDEN (Lokasi,
              Basemap, `.burned-control`, `.map-legend`) yang koordinat
              rem-nya (`top`/`bottom`/`max-height: calc(...)`) harus dijaga
              sinkron manual satu-satu — akar bug nyata: legenda pernah
              `bottom:6.5rem` lalu diturunkan ke `6rem` di mode ringkas (niatnya
              hemat ruang), padahal itu JUSTRU jarak ke zoom+scale Leaflet di
              sudut kiri-bawah (dua kontrol ditumpuk, bukan cuma zoom) —
              hasilnya legenda menutupi baris skala ("500 km" dkk) di laptop
              pas-pasan (mis. Acer TravelMate 1366×768). **Sekarang**:
              keempatnya jadi anak flex `.map-left-stack` (`top:1rem; left:1rem;
              gap:0.65rem`, urutan DOM = urutan tampil: baris Lokasi+Basemap →
              `.burned-control` → `.map-legend`) — jaraknya otomatis dari
              `gap`, BUKAN dihitung manual per elemen lagi. `.map-left-stack`
              sendiri yang men-scroll (`max-height: calc(100% - 1rem - 7.5rem)`,
              SATU angka clearance zoom+scale, bukan diulang di tiap anak) —
              di laptop kecil kelebihan tinggi scroll di dalam wadah ini
              (satu scrollbar), di layar lega (mis. WUXGA 1920×1200) semua
              muat tanpa scroll, tak perlu tuning ulang per resolusi. `.locate-btn`
              & `.burned-control` & `.map-legend` HANYA dipakai di sini (aman
              diubah ke non-`absolute`); `.basemap-switcher` DIPAKAI JUGA oleh
              `KompleksKebakaranView.tsx` (`.kompleks-basemap-switcher`, tanpa
              override posisi sendiri, sepenuhnya bergantung ke base class) —
              base class TETAP `position:absolute` untuk itu, modifier
              `.basemap-switcher--stacked` (HANYA dipakai di `.map-left-stack`)
              yang mematikannya jadi anak flex row biasa. Test regresi struktur:
              `HotspotMap.test.tsx` "groups the left-side map controls into
              one flex stack". `@media (min-width:640px) and (max-height:900px)`
              (naik dari 820 — 820 nyaris tidak pernah kena di laptop 1080p
              dengan browser biasa) cuma membuat `.map-legend` mendatar (2-3
              baris, bukan 5 vertikal) supaya lebih sedikit yang perlu digulir
              — TIDAK lagi menyentuh posisi/max-height (itu urusan
              `.map-left-stack` sekarang, bukan per-breakpoint). `.timeline-control`
              TIDAK dipusatkan pakai translate: dijepit `left:17rem; right:20rem;
              max-width:680px; margin:auto` (lolos legenda kiri & panel
              statistik kanan) dan `bottom:4.75rem` di atas tombol "Sembunyikan
              UI" (`.ui-toggle-btn`, juga bawah-tengah). Tablet 640–1023px:
              pemutar melebar penuh dan legenda disembunyikan via
              `.map-frame:has(.timeline-control)`.
hooks/        useDashboardData.ts (hook utama, ~800 baris — lihat di bawah),
              useBurnedAreaOverlay.ts, useIsMobile.ts
lib/          api.ts (client fetch bertipe; `authFetch`/`downloadWithAuth` untuk panggilan
              /api langsung — WAJIB dipakai ganti `fetch` mentah supaya token JWT ikut saat
              API_REQUIRE_AUTH menyala), date.ts (helper WIB/Asia-Jakarta), hotspotDisplay.ts
constants/    satellites.ts, time-windows.ts (TimePreset: 24h/48h/3d/7d/30d/custom),
              map.ts (`SMOOTH_ZOOM_MAP_PROPS` dipakai di 3 peta: scrollWheelZoom off +
              smoothWheelZoom on lewat lib/leaflet-smooth-wheel-zoom.ts [vendor, MIT];
              zoomSnap 0.25/zoomDelta 0.5 untuk pinch/tombol/fitBounds)
test/         Vitest — *.test.tsx
```

`useDashboardData.ts` adalah satu-satunya hook yang memegang hampir seluruh state dashboard: daftar
layer & hotspot dari API, filter satelit & rentang waktu (preset atau custom), status
loading/error per aksi, stats turunan, status scheduler/history/geojson/storage, dan semua aksi
imperatif (`exportDashboard`, `exportPdf`, `prewarmHistory`, `manualSync`, dll) masing-masing dengan
busy-flag dan pesan error sendiri. Dipanggil SATU KALI di `App.tsx` dan hasilnya dibagi ke semua view
(map/matrix/kps/settings) — jangan buat instance kedua dari hook ini di komponen lain, nanti state
filter waktu tidak sinkron antar-view.

Catatan preset waktu: untuk preset selain "custom" (24 Jam/48 Jam/dst), jendela waktu dihitung relatif
ke `endDate` (state "custom end date"), bukan selalu ke waktu sekarang — normalnya `endDate` = hari
ini, tapi kalau pernah diubah lewat mode Custom lalu berpindah ke preset lain, `endDate` TIDAK
otomatis kembali ke hari ini (lihat komentar di `buildTimeRange`).

Persistensi state (`lib/dashboardPersistence.ts`, dipakai `useDashboardData`): Chrome Android agresif
men-discard tab latar → cold-boot bikin dashboard kosong + reset filter. Dua hal disimpan di
localStorage (kunci ber-versi `etaseneu.dashboard.{filters,cache}.v1`, semua akses `try/catch`):
(1) **filter** — preset waktu, satelit, tanggal custom; dipulihkan saat mount (tanggal custom hanya
kalau preset = `custom`, biar preset lain tetap relatif hari ini). (2) **cache data** — `layers` +
`hotspots` + `remoteStats` terakhir, TTL 6 jam, cap 6000 titik, degradasi bertahap kalau kuota penuh
(kosongkan `geojson` layer → potong hotspot). Cache cuma placeholder visual: kalau ada, boot tidak
menampilkan overlay loading, `isInitLoaded` mulai `true`, `loadInitialData()` tetap jalan diam-diam
dan menimpa (kalau gagal → tetap tampilkan data cache + `loadError`, tidak blank). Hook mengembalikan
`usingCachedData` → banner "Menampilkan data tersimpan — memperbarui…" di `App.tsx`. Cache dihapus
saat logout & saat 401 (`clearDashboardCache`), supaya data user lain tidak bocor sekilas. **Kalau
mengubah bentuk `DashboardHotspot`/`DashboardLayer`, naikkan versi kunci cache.** Filter wilker
(state lokal `HotspotMatrix`) BELUM ikut dipersist.

## Testing

**Backend**: `cd backend && .venv/bin/python -m pytest app/tests -q` (pytest-cov terpasang tapi
`--cov` tidak di-wire otomatis di config manapun — tambahkan manual kalau perlu coverage). WAJIB baca
bahaya #1 di atas sebelum menulis test baru yang menyentuh Postgres/layer sync.

**Backend, tes integrasi PostGIS** (`test_hotspot_matching_integration.py`, 21 tes): MENULIS ke database, jadi dipagari —
hanya jalan bila `ETASENEU_TEST_DATABASE_URL` diisi (nama db wajib mengandung `test`, tidak boleh sama dengan `DATABASE_URL`;
tabel dibuat di skema sementara). Jalankan kontainer `postgis/postgis:16-3.4` terpisah; JANGAN arahkan ke database produksi.
Tanpa variabel itu tes dilewati (skip), bukan gagal.

**Frontend**: `npm test` (vitest run, environment jsdom). Tidak ada script `lint` terpisah — `npm run
build` (`tsc --noEmit && vite build`) merangkap sebagai typecheck. Tidak ada config ESLint di repo ini.

## Menjalankan lokal

- Backend: `cd backend && source .venv/bin/activate && uvicorn app.main:app --reload` — **cek
  `frontend/vite.config.ts` dulu untuk port proxy aktif** (saat ini `127.0.0.1:8011`, BUKAN 8000
  seperti disebut README — README belum di-update mengikuti port proxy yang dipakai).
- Frontend: `cd frontend && npm run dev` (default Vite, port bisa 5173/5174/5180 tergantung yang
  sedang dipakai/bebas).
- Postgres produksi ada di `127.0.0.1:5434` (bukan 5432 default) — lihat `backend/.env`.

## Deploy

Manual lewat Dokploy, TIDAK ada auto-deploy on push. Alurnya: build image dari
`docker-compose.dokploy.yml` (`Dockerfile.api` + `Dockerfile.web`), lalu trigger deploy manual di
Dokploy UI. Setelah mengubah backend/frontend, **selalu ingatkan user untuk redeploy manual**.

Volume mount penting (read-only) ke container `api`: `HOST_SHP_DIR` → `/app/shp` (GeoJSON KPS/Hutan
Adat), `HOST_KLHK_BURNED_AREA_DIR` → `/app/burned_area_klhk`, `HOST_GEE_KEY_PATH` → kredensial GEE
(legacy). Postgres TIDAK dikontainerisasi — jalan di host, diakses lewat
`host.docker.internal:5434` (compose set `extra_hosts`).

Kalau menambah dependency Python baru yang dipakai backend, **jangan lupa tambahkan ke
`backend/requirements.txt`** — env dev lokal (venv) dan image produksi (`pip install -r
requirements.txt`) tidak otomatis sinkron. Ini pernah menyebabkan outage produksi (502 di semua
endpoint) karena `ijson` terpasang di venv lokal tapi lupa ditambahkan ke `requirements.txt`.

`deploy/nginx/etaseneu.conf` (disalin ke `web` saat build, di-`include` nginx pada konteks `http`)
memasang: security header (`X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`,
`Permissions-Policy`, HSTS) — diulang di `location` yang punya `add_header` sendiri karena nginx
mengganti bukan menggabung; **CSP `Content-Security-Policy-Report-Only`** (belum enforce — flip nama
header ke `Content-Security-Policy` setelah console browser bersih); `limit_req` (login 5r/m,
`point-match/analyze` & `export` 10r/m, umum 20r/s burst 40) + `real_ip` dari `X-Forwarded-For` (wajib
di belakang Traefik); `location = /sw.js` & `/registerSW.js` & `/manifest.webmanifest` pakai
`Cache-Control: no-cache` (file PWA bernama tetap, bukan ber-hash — kalau `sw.js` ke-cache lama
update aplikasi tidak pernah sampai; `location =` menang atas regex `\.(js|…)$ immutable`). Ubah file
ini → rebuild `web`. Uji `nginx -t` via
`docker run --rm --add-host api:127.0.0.1 -v $PWD/deploy/nginx/etaseneu.conf:/etc/nginx/conf.d/default.conf:ro nginx:alpine nginx -t`.

**PWA** (`vite-plugin-pwa`, config di `frontend/vite.config.ts`): `registerType: autoUpdate`,
`injectRegister: auto` (registrasi lewat `/registerSW.js` yang di-inject ke `index.html` saat build —
tidak ada import di source, jadi vitest tidak terpengaruh). Service worker `generateSW` **hanya
precache app shell** (JS/CSS/HTML ber-hash, ~1 MB) — `/api` SENGAJA tidak di-cache SW (caching data
ada di `lib/dashboardPersistence.ts` yang tahu cara revalidasi; SW yang menyajikan JSON API basi
malah mem-bypass itu). `navigateFallbackDenylist: [/^\/api\//]`. Manifest + ikon (`public/pwa-*.png`,
`apple-touch-icon.png`, "ES" oranye di latar gelap) di-generate manual. CSP report-only sudah
menambah `worker-src 'self'; manifest-src 'self'`. `sw.js` memanggil `skipWaiting` + `clientsClaim`
(otomatis dari `autoUpdate`), tapi `registerSW.js` bawaan TIDAK me-reload halaman yang sedang jalan
→ `lib/swReload.ts` (`watchServiceWorkerUpdate`, dipanggil di `main.tsx`) dengar `controllerchange`
dan `location.reload()` SEKALI saat SW baru mengambil alih (aktivasi pertama di-skip). Konsekuensi:
setelah deploy, kunjungan berikutnya reload sendiri sekali ke bundle baru — tidak perlu tutup semua
tab dulu.

## Autentikasi

Dua mekanisme TERPISAH, jangan disamakan:

- **`ADMIN_API_KEY`** — melindungi endpoint admin per-request (upload geojson, trigger sync, refresh
  cache, prewarm, `/api/layers` mode penuh). Header `X-Admin-Key`, diverifikasi lewat
  `POST /api/auth/verify` (`core/auth.py::verify_admin_key`). Dipicu dari modal "Pengaturan"
  (`PasswordGateModal.tsx`). Fail-closed (env kosong → 503).
- **Login multi-user berbasis JWT** (gerbang SELURUH tampilan aplikasi) — awalnya satu password
  bersama (`APP_LOGIN_PASSWORD`, 2026-08-24), sejak itu dikembangkan jadi sistem akun sungguhan
  dengan tabel `app_users` (`id`, `username`, `password_hash` [bcrypt], `role` ∈ {`admin`,`user`},
  `created_at`, `updated_at`) via mixin `postgres_store/_users.py`. Login (`POST /api/auth/login`,
  `core/auth.py`) mem-verifikasi lewat `verify_password`, lalu menerbitkan JWT (`issue_token`, HS256,
  30 hari) berisi klaim `sub`/`username`/`role`. Token login dicatat sebagai hash di tabel
  `app_sessions` agar bisa diverifikasi dan direvoke per akun. Endpoint lain membaca token via header
  `Authorization: Bearer <token>` lewat dependency `require_authenticated_user` /
  `require_admin_role`.
  - Saat tabel `app_users` masih kosong, login pertama otomatis mem-seed satu akun `admin` dari
    `APP_LOGIN_PASSWORD` (`ensure_seed_admin`) — env ini sekarang cuma dipakai untuk seed awal,
    bukan lagi dicek langsung tiap login.
  - Manajemen user (list/create/ubah role/ganti password/hapus) ada di `GET/POST/PATCH/DELETE
    /api/auth/users/*`, semuanya `Depends(require_admin_role)`, dirender di tab Pengaturan lewat
    `UserManagementPanel.tsx` (cuma muncul kalau `session.role === "admin"`). Tersedia jumlah sesi
    aktif dan endpoint revoke seluruh sesi akun (untuk akun sendiri, sesi yang sedang dipakai dipertahankan).
    Dua guard penting:
    tidak bisa hapus akun sendiri, dan tidak bisa hapus/demote admin terakhir
    (`count_admins() <= 1`).
  - `AUTH_JWT_SECRET` — **beda sifat** dari `ADMIN_API_KEY`/`APP_LOGIN_PASSWORD`: kalau kosong,
    `get_settings()` auto-generate secret random tiap restart server (bukan fail-closed 503).
    Konsekuensinya cuma "semua sesi JWT jadi invalid, semua orang login ulang" — bukan seluruh situs
    terkunci. Sengaja dibuat begini untuk menghindari mengulang insiden lockout produksi
    `APP_LOGIN_PASSWORD` di bawah. Production sebaiknya tetap set nilai tetap biar sesi tidak hilang
    tiap deploy, tapi ini opsional, bukan wajib.

Session (token + username + role) disimpan di localStorage agar reload/reset halaman tidak memaksa
login ulang. Saat aplikasi dibuka, token diverifikasi ulang lewat `GET /api/auth/session`; logout
lokal juga memanggil `POST /api/auth/logout`. `AUTH_JWT_SECRET` harus tetap di produksi agar token
tidak invalid saat container restart.

**Cloudflare Turnstile di halaman login** (widget "verifikasi manusia"). Dua env terpisah:
`TURNSTILE_SECRET_KEY` (backend, `.env`) + `VITE_TURNSTILE_SITE_KEY` (frontend, di-*bake* saat `vite
build` — bukan runtime). **Sifat fail-open, sama seperti `AUTH_JWT_SECRET`**: kalau
`TURNSTILE_SECRET_KEY` kosong, `POST /api/auth/login` melewati cek captcha sepenuhnya; kalau
`VITE_TURNSTILE_SITE_KEY` kosong, `LoginPage.tsx` tidak merender widget & tombol tidak diblok.
Sengaja begini supaya menambah/melepas captcha tidak bisa mengunci situs (beda dari insiden
`APP_LOGIN_PASSWORD` di bawah). Backend memverifikasi `turnstile_token` ke
`challenges.cloudflare.com/turnstile/v0/siteverify` lewat `services/turnstile_service.py` (semua
kegagalan jaringan → tolak). Cek captcha jalan **sebelum** cek password. `index.html` memuat
`challenges.cloudflare.com/turnstile/v0/api.js` (async defer) tanpa syarat — kalau nanti ada CSP,
`script-src` **dan** `frame-src` harus mengizinkan `https://challenges.cloudflare.com`. Test key resmi
Cloudflare (selalu lolos) ada di kedua `.env.example`. Di produksi **kedua var diisi di tab
Environment stack Dokploy, BUKAN di `.env.dokploy`**: `TURNSTILE_SECRET_KEY` di-*forward* ke container
`api` lewat `environment: TURNSTILE_SECRET_KEY: ${TURNSTILE_SECRET_KEY:-}` di
`docker-compose.dokploy.yml` (service `api` cuma `env_file` → var tab Environment tidak otomatis masuk
container, itu sebabnya perlu baris `environment:` ini); `VITE_TURNSTILE_SITE_KEY` jadi build arg
image `web` (`web.build.args` → `Dockerfile.web` `ARG` → `.env.production.local`, menimpa default
`frontend/.env.production` yang sudah berisi site key produksi). Sebelum `TURNSTILE_SECRET_KEY` diisi,
verifikasi backend non-aktif (widget tetap tampil dari site key yang di-*commit*). Cara cek cepat
apakah enforcement hidup: `POST /api/auth/login` tanpa `turnstile_token` → **400** kalau aktif, **401**
kalau masih fail-open.

**Gate auth API baca** (`API_REQUIRE_AUTH`, default `false`). Historisnya gerbang login HANYA
mengunci tampilan front-end — endpoint baca publik bisa diakses tanpa login. Sejak fitur ini: kalau
`API_REQUIRE_AUTH=true`, SEMUA router baca (`hotspots`, `layers` termasuk `view=preview`, `polygons`,
`stats`, `burned_area`, `hotspot_clusters`, `point_match`, `export`, `wind`, `weather`, GET
`scheduler/status|metrics|burned-area/status`) butuh `Authorization: Bearer <jwt>` sah lewat
dependency `core/auth.require_session_if_enabled`. Selalu publik apa pun nilainya: `/api/health`,
`/api/auth/*`, `/api/metrics` (Prometheus). Router admin (`cache`, `scheduler` POST `/sync`) TIDAK
ketumpuk gate ini — tetap `require_admin_key` (X-Admin-Key ATAU JWT admin), supaya automation
X-Admin-Key-only tidak putus. Frontend `lib/api.ts` melampirkan token ke semua request via
`setAuthToken`; `App.tsx` `setUnauthorizedHandler` → 401 dari API mana pun memaksa logout ke
LoginPage. Di produksi `API_REQUIRE_AUTH` diisi di tab Environment Dokploy (di-*forward* ke container
`api` lewat `docker-compose.dokploy.yml` `environment:`). Rollback = set `false` + redeploy `api`,
tanpa revert kode. Cek cepat: `GET /api/stats` tanpa token → **401** kalau aktif, **200** kalau tidak.
Test lama tetap hijau karena `app/tests/conftest.py` (autouse) mematikan flag ini.

Sama seperti `ADMIN_API_KEY` (lihat catatan di memory project), **jangan pernah asumsikan nilai
`APP_LOGIN_PASSWORD` produksi dari sesi sebelumnya** — selalu konfirmasi ke user, dan set manual di
`.env.dokploy` produksi (tidak ikut ke-copy otomatis dari `.env.dokploy.example`) sebelum redeploy.
Ini insiden nyata: deploy gerbang login pertama kali (2026-08-24) tanpa `APP_LOGIN_PASSWORD`
ter-set di produksi sempat bikin seluruh situs 503 untuk semua orang.

## Model data poligon

Dua layer aktif saat ini: `psagustus2026` (Perhutanan Sosial/KPS) dan `HUTAN_ADAT_APR26` (Hutan
Adat), keduanya di tabel `polygon_metadata` dengan `layer_key` sebagai pembeda. Field utama: `lembaga`,
`nama_prov`, `nama_kab`, `nama_kec`, `nama_desa`, `skema`, `no_sk`, `tgl_sk`, `status`, `wilker_bps`,
`ps_id`, plus beberapa kolom luas (`luas_hk`, `luas_hl`, `luas_hpt`, `luas_hp`, `luas_hpk`, `luas_sk`,
`luas_poli`, `luas_final`), `jml_kk`, `is_active`.

Dataset Perhutanan Sosial dan Hutan Adat punya SKEMA PROPERTI BERBEDA (mis. Hutan Adat tidak punya
`LEMBAGA`, pakai `NAMA_MHA`/`NAMOBJ`; tidak punya `NAMA_PROV`, pakai `PROVINSI`). Selalu pakai
`_field_value()` di `geojson_sync_service.py` (atau alias yang sama) saat membaca properti mentah,
jangan reimplementasi rantai `or` sendiri di file lain.

### Ekspor geometry poligon = khusus admin

Kekhawatiran: dataset batas KPS/Hutan Adat (geometry + atribut) bocor ke non-admin. Aturannya:
non-admin (`user`/`bps`/anonim) boleh MELIHAT poligon di peta, tidak boleh MENGUNDUHnya sebagai
berkas.

- `GET /api/polygons/{id}` — `read_polygon_detail(tolerance=...)` sekarang parametrik. API-nya cek
  `get_current_user_claims`: admin → `tolerance=0.0001` (~11m, perilaku lama); non-admin → `0.001`
  (~110m, cukup buat outline peta detail KPS tapi terlalu kasar buat direpro jadi batas cadastral).
  `tolerance=None` = geometry mentah, **cuma** dipakai endpoint di bawah.
- `GET /api/polygons/{id}/export.geojson` — `Depends(require_admin_role)`, geometry presisi penuh,
  `Content-Disposition: attachment`. Satu-satunya jalur yang mengeluarkan geometry mentah.
- `GET /api/layers?view=full` / `GET /api/layers/{id}` — sudah `verify_admin_key` (tidak diubah).
- Frontend: kolom "Aksi" + tombol "Unduh GeoJSON" per-KPS di `HotspotMatrix.tsx` hanya render kalau
  prop `isAdmin` (`session?.role === "admin"` dari `App.tsx`); tombolnya fetch `/export.geojson`.
  Tombol "Unduh GeoJSON" versi filter (titik hotspot saja, tanpa geometry poligon) TIDAK di-gate.
- Sisa risiko yang diterima: `view=preview` (peta utama) + `/api/polygons/{id}` kasar masih membawa
  atribut poligon (lembaga, no_sk, dll) untuk popup — bisa dipanen lewat network tab. Menutup itu =
  strip atribut per-role, belum dikerjakan.

## Dokumen lain di repo ini

- `docs/monitoring/scheduler-alerting.md` — nama metrik Prometheus/JSON untuk scheduler
  (`etaseneu_scheduler_last_sync_success`, dst.) — jangan duplikasi di sini, rujuk saja.
- `docs/superpowers/plans/*.md` dan `specs/*.md` — dokumen desain historis dari fitur-fitur
  sebelumnya (MVP, scheduler metrics, sync polygon metadata). Konteks sejarah, bukan konvensi hidup.
