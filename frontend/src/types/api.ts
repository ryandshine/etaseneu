export interface HealthResponse {
  status: string;
}

// Sesi login (POST /api/auth/login). Token disimpan di localStorage agar
// reload/reset web tidak memaksa login ulang; endpoint /api/auth/session
// tetap memvalidasi token dan status revoke di server.
export type UserRole = "admin" | "user" | "bps";

export interface AppSession {
  token: string;
  username: string;
  role: UserRole;
  wilker_bps?: string | null;
  expiresAt?: string | null;
}

export interface AppUser {
  id: number;
  username: string;
  role: UserRole;
  wilker_bps?: string | null;
  created_at: string;
  active_sessions?: number;
}

export interface LayerBounds {
  min_lat: number;
  min_lon: number;
  max_lat: number;
  max_lon: number;
}

export interface LayerFeature {
  id: string;
  name: string;
  label: string;
  color: string;
  active: boolean;
  feature_count: number;
  bounds: LayerBounds;
  geojson: Record<string, unknown>;
  geojson_mode?: "preview" | "full";
  agencies?: string[];
}

export type DashboardLayer = Pick<
  LayerFeature,
  "id" | "name" | "label" | "active" | "color" | "bounds" | "geojson" | "geojson_mode" | "feature_count" | "agencies"
>;

export type DashboardHotspot = {
  id: string;
  latitude: number;
  longitude: number;
  source: string;
  satellite: string;
  layerName: string;
  agencyName: string;
  provinceName: string;
  brightness: number | null;
  frp: number | null;
  confidence: string;
  daynight: string;
  detectedAt: string;
  polygonMetadata: Record<string, string>;
  fungsiKawasan?: string;
  namaKawasan?: string;
  kelompokKawasan?: string;
  is_inside?: boolean;
  distance_m?: number;
  distance_km?: number;
  bearing_compass?: string;
  threat_origin?: "internal" | "non_kps" | "neighbor_kps";
  threat_origin_label?: string;
};

export interface LayerListResponse {
  count: number;
  layers: LayerFeature[];
}

export interface PolygonDetail {
  id: number;
  layer_key: string;
  feature_key: string;
  lembaga: string | null;
  nama_prov: string | null;
  nama_kab: string | null;
  nama_kec: string | null;
  nama_desa: string | null;
  skema: string | null;
  no_sk: string | null;
  tgl_sk: string | null;
  status: string | null;
  wilker_bps: string | null;
  ps_id: string | null;
  luas_final: string | null;
  jml_kk: string | null;
  gambut: PolygonGambutSummary | null;
  kph: PolygonKphUnit[] | null;
  geometry: Record<string, unknown>;
}

/** Satu unit KPHP/KPHL yang beririsan poligon ini (>= 1% luas atau >= 1 ha) --
 * `kph` null kalau poligon di luar semua KPH (mis. Jawa/Perhutani, konservasi).
 * `nama_kph` bisa null (kolom ORGANISASI kosong di sumber). Lihat
 * postgres_store/_kph.py. */
export interface PolygonKphUnit {
  jenis_kph: string;
  nama_kph: string | null;
  unit_kph: string;
  luas_ha: number;
  persen: number;
}

/** Irisan gambut FEG (Fungsi Ekosistem Gambut) -- null kalau KPS ini tidak
 * beririsan gambut sama sekali (mayoritas kasus). Lihat postgres_store/_gambut.py. */
export interface PolygonGambutSummary {
  total_ha: number;
  by_fungsi: Record<string, number>;
  khg: Array<{
    kode_khg: string;
    nama_khg: string;
    fungsi: string;
    kubah_gmbt: string;
    luas_ha: number;
  }>;
  /** Bentuk irisan gambut x poligon KPS ini (2026-09-27) -- null kalau query
   * spasialnya gagal/kosong walau `total_ha` di atas > 0 (mis. hasil irisan
   * cuma GeometryCollection). Satu Feature per KHG, properti sama seperti
   * satu entri `khg[]` di atas. */
  geometry: PolygonGambutFeatureCollection | null;
}

export type PolygonGambutFeatureCollection = {
  type: "FeatureCollection";
  features: Array<{
    type: "Feature";
    geometry: Record<string, unknown>;
    properties: { kode_khg: string; nama_khg: string; fungsi: string; kubah_gmbt: string };
  }>;
};

export interface HotspotQueryParams {
  start_at: string;
  end_at: string;
  satellites?: string[];
  active_layers?: string[];
  view?: "map" | "full";
}

export interface HotspotRecord {
  id?: string;
  source?: string;
  satellite?: string;
  latitude?: number;
  longitude?: number;
  brightness?: number | null;
  frp?: number | null;
  confidence?: string | null;
  daynight?: string | null;
  detected_at?: string;
  layer_id?: string;
  layer_name?: string;
  agency_name?: string;
  province_name?: string;
  polygon_metadata?: Record<string, string>;
  // Atribusi fungsi kawasan hutan KLHK. Bentuk objek `kawasan_hutan` datang
  // dari view=full; `fungsi_kawasan`/`kelompok` datar datang dari view=map.
  kawasan_hutan?: KawasanHutan | null;
  fungsi_kawasan?: string;
  kelompok?: string;
  // Field tambahan saat hotspot berasal dari perimeter threat / buffer luar
  is_inside?: boolean;
  distance_m?: number;
  distance_km?: number;
  bearing_deg?: number | null;
  bearing_compass?: string;
  threat_origin?: "internal" | "non_kps" | "neighbor_kps";
  threat_origin_label?: string;
}

export interface SurroundingHotspotItem {
  id: string;
  source: string;
  satellite: string;
  latitude: number;
  longitude: number;
  brightness: number | null;
  confidence: string | null;
  frp: number;
  detected_at: string;
  is_inside: boolean;
  distance_m: number;
  distance_km: number;
  bearing_deg: number | null;
  bearing_compass: string;
  threat_origin: "internal" | "non_kps" | "neighbor_kps";
  threat_origin_label: string;
  agency_name: string | null;
  layer_key: string | null;
  polygon_metadata: Record<string, unknown>;
}

export interface SurroundingHotspotResponse {
  polygon_id: number;
  buffer_km: number;
  total_inside: number;
  total_outside: number;
  total_hotspots: number;
  hotspots: SurroundingHotspotItem[];
}

export interface KawasanHutan {
  kode?: number | null;
  fungsi?: string | null;
  singkatan?: string | null;
  nama_kawasan?: string | null;
  kelompok?: string | null;
}

export interface StatsSummary {
  total: number;
  by_source: Record<string, number>;
  by_layer: Record<string, number>;
}

export interface HotspotCollectionResponse {
  count: number;
  hotspots: HotspotRecord[];
  stats: StatsSummary;
}

export type StatsResponse = StatsSummary;

// Kompleks Kebakaran: kelompok titik hotspot yang berdekatan ruang & waktu
// (ST-DBSCAN dihitung server-side lewat self-join PostGIS, lihat
// backend/app/services/hotspot_cluster_service.py). "sensitivity" adalah
// preset bahasa awam (ketat/sedang/longgar) -- parameter mentah (eps_km dst)
// sengaja tidak diekspos ke frontend.
export type ClusterSensitivity = "ketat" | "sedang" | "longgar";

export interface ClusterLocation {
  location_id: number;
  hotspot_count: number;
  centroid_lat: number;
  centroid_lon: number;
  first_detected_at: string;
  last_detected_at: string;
  polygon_hotspot_count: number;
  outside_polygon_hotspot_count: number;
}

export interface ClusterPolygonSummary {
  polygon_metadata_id: number;
  name: string | null;
  wilker_bps: string | null;
  province_name: string | null;
  hotspot_count: number;
  location_count: number;
}

export interface ClusterRecord {
  cluster_id: number;
  hotspot_count: number;
  centroid_lat: number;
  centroid_lon: number;
  epicenter_lat?: number;
  epicenter_lon?: number;
  max_frp?: number | null;
  first_detected_at: string;
  last_detected_at: string;
  dominant_agency: string | null;
  core_point_count?: number;
  dominant_wilker?: string | null;
  dominant_province?: string | null;
  /** Union buffer ε dari seluruh core point; footprint audit cluster. */
  footprint?: Record<string, unknown> | null;
  affected_wilkers?: Array<{ name: string; hotspot_count: number }>;
  affected_provinces?: Array<{ name: string; hotspot_count: number }>;
  affected_agencies?: Array<{ name: string; hotspot_count: number }>;
  location_count?: number;
  locations_in_polygon?: number;
  polygon_hotspot_count?: number;
  outside_polygon_hotspot_count?: number;
  dominant_polygon?: ClusterPolygonSummary | null;
  polygons?: ClusterPolygonSummary[];
  locations?: ClusterLocation[];
}

export interface ClusterPoint {
  id: number;
  latitude: number;
  longitude: number;
  detected_at: string;
  agency_name: string | null;
  polygon_metadata_id?: number | null;
  polygon_agency_name?: string | null;
  wilker_bps?: string | null;
  province_name?: string | null;
  cluster_id: number;
  is_core?: boolean;
}

export interface ClusterStats {
  total_hotspots_in_range: number;
  clustered_hotspots: number;
  unclustered_hotspots: number;
}

export interface ClusterCollectionResponse {
  count: number;
  clusters: ClusterRecord[];
  stats: ClusterStats;
  sensitivity: ClusterSensitivity;
  range_start: string;
  range_end: string;
  points?: ClusterPoint[];
}

export interface HotspotClusterQueryParams {
  start_at?: string;
  end_at?: string;
  sensitivity?: ClusterSensitivity;
}

// Frekuensi Kebakaran per KPS: berapa periode (bulan) terpisah tiap KPS
// pernah tercatat luas bekas terbakar resmi KLHK (bukan dari hotspot NASA
// FIRMS) -- dipakai kolom "Frekuensi" di Buku Besar dan badge di halaman
// Detail KPS. Lihat backend/app/services/postgres_store/_burned_area.py::burn_frequency_by_lembaga.
export interface BurnFrequencyRecord {
  lembaga: string;
  periode_terbakar: number;
  pertama: string | null;
  terakhir: string | null;
  total_ha: number;
}

export interface BurnFrequencyResponse {
  rows: BurnFrequencyRecord[];
}

export interface BurnedAreaKawasanRow {
  kode: number | null;
  singkatan: string;
  fungsi: string;
  kelompok: string;
  luas_ha: number;
}

export interface BurnedAreaKawasanResponse {
  rows: BurnedAreaKawasanRow[];
  total_ha: number;
  source: string;
  period: string;
}

export interface HistoryLayerStatus {
  layer_id: string;
  cached: boolean;
  satellites: string[];
  coverage_start: string | null;
  coverage_end: string | null;
  hotspot_count: number;
}

export interface HistoryStatusResponse {
  year: number;
  cached: boolean;
  satellites: string[];
  layers: HistoryLayerStatus[];
}

export interface StorageStatusResponse {
  database_enabled: boolean;
  database_url_present: boolean;
  last_hotspot_sync_at: string | null;
  last_hotspot_sync_count: number;
  tables: {
    layers: number;
    geojson_file_registry: number;
    hotspot_history_archives: number;
    api_cache_entries: number;
    hotspot_observations: number;
    hotspot_sync_state: number;
  };
}

export interface GeoJsonRegistryFile {
  file_name: string;
  file_path: string;
  layer_key: string;
  checksum: string;
  mtime: string;
  last_synced_at: string | null;
  last_sync_status: string;
  last_sync_message: string;
  feature_count: number;
  is_active: boolean;
}

export interface GeoJsonStatusResponse {
  database_enabled: boolean;
  database_url_present: boolean;
  count: number;
  active_count: number;
  inactive_count: number;
  files: GeoJsonRegistryFile[];
}

export interface SchedulerMetricsResponse {
  scheduler_enabled: boolean;
  interval_hours: number;
  schedule_hours?: number[];
  schedule_label?: string;
  schedule_timezone?: string;
  nasa_api_configured: boolean;
  current_time_utc: string;
  last_sync_at: string | null;
  last_successful_sync_at: string | null;
  last_sync_status: string;
  last_sync_hotspot_count: number;
  last_new_hotspot_count: number;
  has_new_hotspot: boolean;
  new_hotspot_over_threshold: boolean;
  new_hotspot_alert_threshold: number;
  seconds_since_last_sync: number | null;
  seconds_since_last_successful_sync: number | null;
  consecutive_failures: number;
  last_error: string | null;
  next_scheduled_sync_at: string | null;
}

export interface ManualSyncResponse {
  triggered: boolean;
  message?: string;
  reason?: string;
}

export interface ApiClient {
  baseUrl: string;
  endpoints: {
    health: string;
    layers: string;
    layer: (id: string) => string;
    hotspots: string;
    stats: string;
    cacheHistoryStatus: string;
    cacheHistoryPrewarm: string;
    geojsonStatus: string;
    schedulerMetrics: string;
    schedulerSync: string;
    notifications: string;
  };
  getHealth: () => Promise<HealthResponse>;
  getLayers: (view?: "preview" | "full") => Promise<LayerListResponse>;
  getLayer: (id: string, view?: "preview" | "full") => Promise<LayerFeature>;
  getHotspots: (params: HotspotQueryParams) => Promise<HotspotCollectionResponse>;
  getStats: (params: HotspotQueryParams) => Promise<StatsResponse>;
  getHotspotClusters: (params: HotspotClusterQueryParams) => Promise<ClusterCollectionResponse>;
  getBurnFrequency: () => Promise<BurnFrequencyResponse>;
  getBurnedAreaByKawasan: (province?: string) => Promise<BurnedAreaKawasanResponse>;
  getHistoryStatus: (params: HotspotQueryParams & { year: number }) => Promise<HistoryStatusResponse>;
  prewarmHistory: (
    params: HotspotQueryParams & { year: number },
    adminKey?: string | null,
    authToken?: string | null
  ) => Promise<HistoryStatusResponse>;
  getGeojsonStatus: () => Promise<GeoJsonStatusResponse>;
  getStorageStatus: () => Promise<StorageStatusResponse>;
  getSchedulerMetrics: () => Promise<SchedulerMetricsResponse>;
  triggerManualSync: (adminKey?: string | null, authToken?: string | null) => Promise<ManualSyncResponse>;
  getNotifications: (limit?: number) => Promise<NotificationListResponse>;
  triggerTestNotification: (
    payload?: { bot_token?: string; chat_id?: string },
    adminKey?: string | null,
    authToken?: string | null
  ) => Promise<{ success: boolean; notification: HotspotNotification; message: string }>;
  getPolygonSurroundingHotspots: (
    polygonId: number,
    params?: {
      buffer_km?: number;
      start_at?: string;
      end_at?: string;
      satellites?: string[];
    }
  ) => Promise<SurroundingHotspotResponse>;
}

export interface HotspotNotificationItem {
  latitude: number;
  longitude: number;
  frp: number | null;
  confidence: "Tinggi" | "Sedang" | string;
  raw_confidence?: string;
  agency_name?: string;
  province_name?: string;
  kabupaten_name?: string;
  desa_name?: string;
  wilker_bps?: string;
  satellite?: string;
  google_maps_url: string;
}

export interface HotspotNotification {
  id: string;
  type: string;
  title: string;
  message: string;
  hotspot_count: number;
  severity: "info" | "warning" | "danger";
  metadata?: {
    provinces?: string[];
    agencies?: string[];
    wilker_bps?: string[];
    satellites?: string[];
    max_frp?: number;
    has_high_confidence?: boolean;
    synced_at?: string;
    schedule?: string;
    hotspots?: HotspotNotificationItem[];
  };
  created_at: string;
}

export interface NotificationListResponse {
  total: number;
  notifications: HotspotNotification[];
}

export interface KpsCatalogItem {
  id: number;
  layer_key: string | null;
  feature_key: string | null;
  lembaga: string;
  no_sk: string;
  tgl_sk: string | null;
  skema: string;
  nama_prov: string;
  nama_kab: string;
  nama_kec: string;
  nama_desa: string;
  wilker_bps: string;
  ps_id: string | null;
  luas_final: number;
  luas_hl: number;
  luas_hp: number;
  luas_hpt: number;
  luas_hpk: number;
  luas_hk: number;
  jml_kk: number;
  hotspot_count_30d: number;
  last_hotspot_at: string | null;
  burned_area_ha: number;
}

export interface KpsCatalogMeta {
  summary: {
    total_kps: number;
    total_luas_ha: number;
    total_provinsi: number;
    total_balai: number;
    kps_hotspot_30d: number;
    kps_burned: number;
  };
  filters: {
    skemas: string[];
    wilkers: string[];
    provinces: string[];
  };
}

export interface KpsCatalogResponse {
  pagination: {
    page: number;
    page_size: number;
    total_records: number;
    total_pages: number;
  };
  items: KpsCatalogItem[];
}

