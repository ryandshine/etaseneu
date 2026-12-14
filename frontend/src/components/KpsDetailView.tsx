import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronLeft, Clock, Download, Film, Info, ShieldAlert, X } from "lucide-react";
import { CircleMarker, GeoJSON, LayerGroup, MapContainer, Pane, Popup, TileLayer, ZoomControl, useMap } from "react-leaflet";
import { SmokeControl } from "./SmokeControl";
import { SmokeMapLayers } from "./SmokeLayers";
import { useSmokeLayers } from "../hooks/useSmokeLayers";
import { canvas as buildLeafletCanvas, circleMarker as buildLeafletCircleMarker, geoJSON as buildLeafletGeoJSON } from "leaflet";
import type { CircleMarker as LCircleMarker, LayerGroup as LLayerGroup } from "leaflet";

import { SATELLITE_OPTIONS } from "../constants/satellites";
import { TIME_PRESET_OPTIONS } from "../constants/time-windows";
import { SMOOTH_ZOOM_MAP_PROPS } from "../constants/map";
import { useHotspotTimeline } from "../hooks/useHotspotTimeline";
import { useIsMobile } from "../hooks/useIsMobile";
import { bucketLabelWIB, opacityForBucket } from "../lib/hotspotTimeline";
import { applyMarkerOpacity } from "../lib/leafletMarkerOpacity";
import { authFetch, createApiClient } from "../lib/api";
import { getTodayWIB } from "../lib/date";
import type { DashboardHotspot, PolygonDetail, SurroundingHotspotItem } from "../types/api";
import { ExportAnimationModal } from "./ExportAnimationModal";
import { exportToGif, exportToVideo, downloadBlob, extensionForExportBlob } from "../lib/exportAnimation";
import { HotspotPopupContent } from "./HotspotPopupContent";
import { periodKey, periodLabel, periodsFromPieces, s2PeriodColor, s2PieceStyle } from "../lib/s2Periods";
import { HotspotTimelineControl } from "./HotspotTimelineControl";
import { WeatherConditionCard } from "./WeatherConditionCard";
import {
  buildComparison,
  formatConfidence,
  formatMetadataValue,
  formatNumber,
  formatTimestamp,
  getConfidenceCategory,
  getFrpCategory,
  getStatusLabel,
  mapHotspotRecordToDashboardHotspot,
  normalizeFrpCategoryLabel
} from "../lib/hotspotDisplay";

const api = createApiClient();

const DETECTION_PAGE_SIZE = 10;

const MONTH_LABELS = [
  "Januari", "Februari", "Maret", "April", "Mei", "Juni",
  "Juli", "Agustus", "September", "Oktober", "November", "Desember"
];

type BurnedAreaRow = {
  polygon_metadata_id: number;
  layer_key: string;
  year: number;
  month: number;
  burned_area_ha: number;
  source: string;
};

type BurnedAreaFeatureCollection = {
  type: "FeatureCollection";
  features: Array<{
    type: "Feature";
    geometry: Record<string, unknown>;
    properties: { year: number; month: number; burned_area_ha: number; is_estimated: boolean };
  }>;
};

// Estimasi MANDIRI Sentinel-2 dNBR -- terpisah total dari rekap resmi KLHK
// (BurnedAreaRow di atas). Angkanya estimasi, belum terverifikasi.
type S2BurnedRow = {
  polygon_metadata_id: number;
  year: number;
  month: number;
  area_ha: number;
  hotspot_count_month: number;
  has_hotspot: boolean;
  computed_at: string | null;
};

// KPS yang terbakar di >1 bulan: backend memecah geometrinya jadi potongan
// tak-tumpang-tindih per BULAN PERTAMA TERDETEKSI (`year`/`month`), dengan
// `redetected_in` = bulan belakangan yang mendeteksinya lagi -- sama seperti
// Live Map, lihat lib/s2Periods.ts. `area_ha` = luas seluruh bulan itu,
// `piece_ha` = luas potongan yang digambar.
type S2BurnedFeatureCollection = {
  type: "FeatureCollection";
  features: Array<{
    type: "Feature";
    geometry: Record<string, unknown>;
    properties: {
      year: number;
      month: number;
      area_ha: number;
      hotspot_count_month: number;
      has_hotspot: boolean;
      redetected_in?: string[];
      piece_ha?: number;
    };
  }>;
};

type KpsDetailViewProps = {
  agency: string;
  hotspots: DashboardHotspot[];
  onClose: () => void;
  onExportPdf: (filters: { agency?: string }) => void;
  isExportingPdf: boolean;
  initialPolygonId?: number | null;
  /** Buka menu "Tutupan Lahan" langsung ke poligon ini. Opsional -- kalau
   *  tidak diberikan, baris ringkas tutupan lahan tidak dirender sama sekali. */
  onOpenTutupanLahan?: (polygonId: number) => void;
};

// Baris ringkas pengganti panel tutupan lahan penuh (dipindah jadi menu
// tersendiri, lihat TutupanLahanView.tsx) -- cuma fetch status ringan, BUKAN
// hasil/overlay. Satu sumber kebenaran visual: grafik & peta rona lengkapnya
// cuma ada di menu itu.
function LandCoverSummaryLink({
  polygonId,
  onOpen,
}: {
  polygonId: number;
  onOpen: (polygonId: number) => void;
}) {
  const [state, setState] = useState<"loading" | "idle" | "running" | "done" | "error">("loading");
  const [computedAt, setComputedAt] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    authFetch(`/api/land-cover/status?polygon_id=${polygonId}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { state: string; computed_at: string | null };
      })
      .then((data) => {
        if (cancelled) return;
        setState((data.state as typeof state) || "idle");
        setComputedAt(data.computed_at);
      })
      .catch(() => {
        if (!cancelled) setState("idle");
      });
    return () => {
      cancelled = true;
    };
  }, [polygonId]);

  if (state === "loading") return null;

  const label =
    state === "done"
      ? `Terklasifikasi${computedAt ? ` · diperbarui ${new Date(computedAt).toLocaleDateString("id-ID", { day: "2-digit", month: "short", year: "numeric" })}` : ""}`
      : state === "running"
        ? "Sedang diproses"
        : state === "error"
          ? "Gagal, coba lagi"
          : "Belum dianalisis";

  return (
    <button type="button" className="lc-summary-link" onClick={() => onOpen(polygonId)}>
      <span className="lc-summary-link__label">Tutupan Lahan</span>
      <span className="lc-summary-link__status">{label} →</span>
    </button>
  );
}

function sourceColor(source: string): string {
  if (source === "MODIS") {
    return "#B92216";
  }
  if (source.startsWith("VIIRS")) {
    return "#facc15";
  }
  return "#B7C688";
}

// Batas hari kalender WIB (UTC+7) untuk tanggal "YYYY-MM-DD" dari <input
// type="date">. Dipakai cuma di sini karena inputnya selalu tanggal valid
// (bukan input mengetik-bebas seperti di FilterPanel), jadi tidak perlu
// penjagaan tanggal-tidak-valid seperti `getWibDate` di useDashboardData.ts.
function wibDateBoundaryIso(dateStr: string, endOfDay: boolean): string {
  return new Date(`${dateStr}T${endOfDay ? "23:59:59" : "00:00:00"}+07:00`).toISOString();
}

// Titik tengah (bounding-box midpoint) dari geometry GeoJSON apa pun --
// Point, Polygon, atau MultiPolygon -- dipakai utk tombol "Salin
// koordinat"/"Google Maps" di popup area terbakar. Bukan centroid presisi
// (cukup utk "buka titik ini di peta lain", bukan perhitungan luas).
function geometryCenter(geometry: { type: string; coordinates: unknown }): { lat: number; lon: number } | null {
  const points: Array<[number, number]> = [];

  function collect(coords: unknown): void {
    if (!Array.isArray(coords)) {
      return;
    }
    if (typeof coords[0] === "number" && typeof coords[1] === "number") {
      points.push([coords[0], coords[1]]);
      return;
    }
    coords.forEach(collect);
  }

  collect(geometry?.coordinates);
  if (points.length === 0) {
    return null;
  }

  const lons = points.map((p) => p[0]);
  const lats = points.map((p) => p[1]);
  return {
    lat: (Math.min(...lats) + Math.max(...lats)) / 2,
    lon: (Math.min(...lons) + Math.max(...lons)) / 2
  };
}

// Preset "24 Jam/48 Jam/dst" dari dashboard (constants/time-windows.ts).
// "Custom" dipisah -- preset lain punya `hours` numerik yang tinggal dipakai
// applyTimePreset(), sedangkan "Custom" (hours:0) tidak punya rentang tetap
// untuk di-apply (definisinya justru "apa pun selain preset di atas").
// Dulu makanya dibuang total (lihat riwayat commit) dengan alasan "field
// Dari/Ke sendiri sudah jadi jalur custom" -- tapi itu bikin baris preset di
// sini beda dari Live Map/Matriks Data yang selalu punya chip "Custom"
// (dilaporkan user 2026-09-12, "kurang" dibanding menu lain). Sekarang
// ditampilkan lagi sebagai chip status (bukan trigger applyTimePreset) --
// lihat penggunaannya di JSX.
const HOTSPOT_DAY_PRESETS = TIME_PRESET_OPTIONS.filter((preset) => preset.value !== "custom");
const CUSTOM_TIME_PRESET = TIME_PRESET_OPTIONS.find((preset) => preset.value === "custom")!;

// Tanggal "YYYY-MM-DD" mundur `days` hari kalender dari tanggal acuan --
// aritmetika tanggal murni (bukan waktu presisi jam), jadi aman dari isu
// DST/offset karena dikerjakan di "tanggal pura-pura UTC", bukan waktu asli.
function subtractDaysFromDateString(dateStr: string, days: number): string {
  const [year, month, day] = dateStr.split("-").map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() - days);
  return base.toISOString().slice(0, 10);
}

// Peta polygon detail dimulai dari view Indonesia lalu di-fit ke batas
// polygon setelah geometrinya datang -- fitBounds butuh instance peta, jadi
// harus jadi komponen anak MapContainer sendiri (pola yang sama dengan
// MapViewport di HotspotMap.tsx).
function FitToPolygon({ geometry }: { geometry: Record<string, unknown> }) {
  const map = useMap();

  useEffect(() => {
    try {
      const layer = buildLeafletGeoJSON(geometry as never);
      const bounds = layer.getBounds();
      if (bounds.isValid()) {
        // Ukuran disegarkan dulu: fitBounds menghitung zoom dari ukuran yang
        // Leaflet KIRA dimilikinya, jadi kalau kontainer sudah tumbuh tanpa
        // sepengetahuan Leaflet, hasil fit-nya ikut meleset.
        map.invalidateSize({ animate: false });
        map.fitBounds(bounds, { padding: [32, 32] });
      }
    } catch {
      // Geometry tidak valid -- peta tetap di posisi default, tidak fatal.
    }
  }, [geometry, map]);

  return null;
}

/**
 * Beritahu Leaflet setiap kali kontainernya berubah ukuran.
 *
 * Tinggi peta di halaman ini ditentukan oleh baris grid, yang tingginya
 * mengikuti sidebar kiri -- dan sidebar itu baru terisi setelah data detail
 * tiba dari server. Leaflet mengukur kontainernya sekali saat inisialisasi dan
 * tidak memantau perubahan ukuran, sehingga ia hanya menggambar ubin untuk
 * area lama: peta tampak terpotong dengan area hitam di bawahnya.
 *
 * Sengaja hanya invalidateSize, tanpa fitBounds ulang, supaya posisi dan zoom
 * yang sedang dilihat pengguna tidak tereset setiap kali ada perubahan tata
 * letak (mis. saat jendela diubah ukurannya).
 */
function KeepMapSized() {
  const map = useMap();

  useEffect(() => {
    const container = map.getContainer();
    if (typeof ResizeObserver === "undefined") {
      return;
    }

    let frame = 0;
    const observer = new ResizeObserver(() => {
      // Ditunda ke frame berikutnya supaya pengukuran ulang terjadi setelah
      // browser selesai menata ulang, bukan di tengah-tengahnya.
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => map.invalidateSize({ animate: false }));
    });

    observer.observe(container);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [map]);

  return null;
}

const INFO_FIELDS: Array<[label: string, key: keyof PolygonDetail]> = [
  ["Balai PS", "wilker_bps"],
  ["Provinsi", "nama_prov"],
  ["Kabupaten", "nama_kab"],
  ["Kecamatan", "nama_kec"],
  ["Desa", "nama_desa"],
  ["Skema", "skema"],
  ["No. SK", "no_sk"],
  ["Tanggal SK", "tgl_sk"],
  ["Status", "status"],
  ["PS ID", "ps_id"],
  ["Luas Final (Ha)", "luas_final"],
  ["Jumlah KK", "jml_kk"]
];

type KpsMarkersLayerProps = {
  hotspots: DashboardHotspot[];
  renderer: ReturnType<typeof buildLeafletCanvas>;
  onSelect: (id: string) => void;
  registerMarker: (id: string, layer: LCircleMarker | null) => void;
};

function mapSurroundingToDashboardHotspot(item: SurroundingHotspotItem): DashboardHotspot {
  return {
    id: String(item.id),
    latitude: item.latitude,
    longitude: item.longitude,
    source: item.source,
    satellite: item.satellite,
    layerName: item.layer_key ?? "perimeter_threat",
    agencyName: item.agency_name ?? (item.is_inside ? "Dalam Kawasan" : "Luar Kawasan"),
    provinceName: "",
    brightness: item.brightness,
    frp: item.frp,
    confidence: item.confidence ?? "nominal",
    daynight: "D",
    detectedAt: item.detected_at,
    polygonMetadata: {
      LEMBAGA: item.agency_name ?? (item.is_inside ? "Dalam Kawasan" : "Luar Kawasan"),
      is_external: item.is_inside ? "false" : "true",
      distance_m: String(item.distance_m ?? 0),
      distance_km: String(item.distance_km ?? 0),
      bearing_compass: item.bearing_compass ?? "",
      threat_origin: item.threat_origin ?? "internal",
    },
    fungsiKawasan: "",
    namaKawasan: "",
    kelompokKawasan: "",
    is_inside: item.is_inside,
    distance_m: item.distance_m,
    distance_km: item.distance_km,
    bearing_compass: item.bearing_compass,
    threat_origin: item.threat_origin,
    threat_origin_label: item.threat_origin_label,
  };
}

// Sama pola dengan HotspotMarkersLayer di HotspotMap.tsx: diekstrak ke
// child `memo` supaya animasi timeline TIDAK me-render ulang seluruh
// `KpsDetailView` (tabel deteksi, grafik, dst. di bawah peta) tiap tick --
// playback menata style tiap marker secara imperatif lewat ref.
const KpsHotspotMarkersLayer = memo(function KpsHotspotMarkersLayer({
  hotspots,
  renderer,
  onSelect,
  registerMarker
}: KpsMarkersLayerProps) {
  return (
    <>
      {hotspots.map((hotspot) => {
        const isExternal = hotspot.is_inside === false;
        return (
          <CircleMarker
            key={hotspot.id}
            center={[hotspot.latitude, hotspot.longitude]}
            radius={isExternal ? 7 : 6}
            renderer={renderer}
            ref={(l) => registerMarker(hotspot.id, (l as unknown as LCircleMarker | null) ?? null)}
            pathOptions={
              isExternal
                ? {
                    color: "#f59e0b",
                    weight: 2.2,
                    dashArray: "3 3",
                    fillColor: hotspot.threat_origin === "non_kps" ? "#f59e0b" : "#f43f5e",
                    fillOpacity: 0.9
                  }
                : {
                    color: "#1b120d",
                    weight: 2,
                    fillColor: sourceColor(hotspot.source),
                    fillOpacity: 0.95
                  }
            }
            eventHandlers={{ click: () => onSelect(hotspot.id) }}
          >
            <Popup pane="popupPane">
              <HotspotPopupContent hotspot={hotspot} />
            </Popup>
          </CircleMarker>
        );
      })}
    </>
  );
});

export function KpsDetailView({
  agency,
  hotspots,
  onClose,
  onExportPdf,
  isExportingPdf,
  initialPolygonId,
  onOpenTutupanLahan
}: KpsDetailViewProps) {
  const isMobile = useIsMobile();

  // Filter waktu independen, khusus halaman ini -- kosong (default) berarti
  // "ikuti apa pun rentang dashboard yang aktif" (perilaku lama, tidak
  // berubah). Begitu keduanya terisi, `customHotspots` menggantikan `hotspots`
  // sebagai sumber data (lihat `kpsHotspots` di bawah), dan riwayat KLHK ikut
  // disaring ke rentang yang sama di titik pemakaiannya.
  const [customStartDate, setCustomStartDate] = useState("");
  const [customEndDate, setCustomEndDate] = useState("");
  const [customHotspots, setCustomHotspots] = useState<DashboardHotspot[] | null>(null);
  const [customLoading, setCustomLoading] = useState(false);
  const [customError, setCustomError] = useState<string | null>(null);
  const isCustomRangeActive = Boolean(customStartDate && customEndDate);

  // Isi otomatis Dari/Ke dari preset waktu (24 Jam/48 Jam/dst), berpatokan ke
  // hari ini (WIB) -- klik ulang preset yang sama sesudah mengubah tanggal
  // manual mengembalikannya ke rentang preset itu lagi.
  const applyTimePreset = (hours: number) => {
    const days = Math.max(1, Math.round(hours / 24));
    const today = getTodayWIB();
    setCustomEndDate(today);
    setCustomStartDate(subtractDaysFromDateString(today, days - 1));
  };

  const isTimePresetActive = (hours: number): boolean => {
    if (!customStartDate || !customEndDate) {
      return false;
    }
    const days = Math.max(1, Math.round(hours / 24));
    const today = getTodayWIB();
    return customEndDate === today && customStartDate === subtractDaysFromDateString(today, days - 1);
  };

  // Semua titik hotspot milik KPS ini sudah tersedia dari dataset yang sama
  // dipakai Buku Besar -- tidak perlu endpoint tambahan, tinggal disaring
  // pakai nama KPS (LEMBAGA/agencyName), yang selalu ada di tiap baris
  // (beda dari polygon_metadata_id yang bisa saja belum ke-link).
  const kpsHotspots = useMemo(
    () =>
      (customHotspots ?? hotspots)
        .filter((hotspot) => formatMetadataValue(hotspot.polygonMetadata.LEMBAGA || hotspot.agencyName) === agency)
        .sort((a, b) => new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime()),
    [hotspots, customHotspots, agency]
  );

  // Cari ID polygon dari prop initialPolygonId atau hotspot MANAPUN di grup ini
  // yang sudah ke-link -- bukan cuma yang terbaru, supaya satu-dua titik yang
  // belum sempat ke-spatial-join tidak bikin seluruh halaman kehilangan polygon-nya.
  //
  // Sengaja pakai `hotspots` (prop dashboard, tidak disaring rentang
  // kustom), BUKAN `kpsHotspots` -- polygon KPS adalah entitas tetap,
  // resolusinya tidak boleh hilang cuma karena rentang waktu kustom
  // kebetulan tidak berisi titik untuk KPS ini.
  const hotspotPolygonId = useMemo(() => {
    if (typeof initialPolygonId === "number" && Number.isFinite(initialPolygonId)) {
      return initialPolygonId;
    }
    for (const hotspot of hotspots) {
      if (formatMetadataValue(hotspot.polygonMetadata.LEMBAGA || hotspot.agencyName) !== agency) {
        continue;
      }
      const raw = hotspot.polygonMetadata.polygon_metadata_id;
      const parsed = raw ? Number(raw) : NaN;
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
    return null;
  }, [initialPolygonId, hotspots, agency]);

  const [detail, setDetail] = useState<PolygonDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Polygon ID efektif: bisa berasal dari hotspot/initialPolygonId, atau
  // terisi setelah detail poligon berhasil dimuat via lookup nama lembaga (/api/polygons/by-agency).
  const polygonId = hotspotPolygonId ?? (detail ? detail.id : null);

  // Kontrol zona penyangga (buffer) untuk menyertakan hotspot di luar poligon KPS (khusus analisis perimeter, default nonaktif)
  const [includeSurrounding, setIncludeSurrounding] = useState(false);
  const [bufferKm, setBufferKm] = useState<number>(5.0);
  const [surroundingData, setSurroundingData] = useState<SurroundingHotspotItem[] | null>(null);
  const [surroundingLoading, setSurroundingLoading] = useState(false);

  const [confidenceFilter, setConfidenceFilter] = useState<string>("");

  // Rentang waktu dashboard efektif saat filter tanggal kustom halaman ini tidak aktif
  const dashboardTimeRange = useMemo(() => {
    if (!hotspots || hotspots.length === 0) return { start_at: undefined, end_at: undefined };
    let minT = Infinity;
    let maxT = -Infinity;
    for (const h of hotspots) {
      const t = new Date(h.detectedAt).getTime();
      if (!Number.isNaN(t)) {
        if (t < minT) minT = t;
        if (t > maxT) maxT = t;
      }
    }
    if (!Number.isFinite(minT) || !Number.isFinite(maxT)) {
      return { start_at: undefined, end_at: undefined };
    }
    return {
      start_at: new Date(minT - 3600000).toISOString(),
      end_at: new Date(maxT + 3600000).toISOString()
    };
  }, [hotspots]);

  useEffect(() => {
    if (polygonId === null) {
      setSurroundingData(null);
      return;
    }

    let active = true;
    setSurroundingLoading(true);

    const startIso = isCustomRangeActive
      ? wibDateBoundaryIso(customStartDate, false)
      : dashboardTimeRange.start_at;
    const endIso = isCustomRangeActive
      ? wibDateBoundaryIso(customEndDate, true)
      : dashboardTimeRange.end_at;

    api
      .getPolygonSurroundingHotspots(polygonId, {
        buffer_km: bufferKm,
        start_at: startIso,
        end_at: endIso,
        satellites: SATELLITE_OPTIONS.map((o) => o.value)
      })
      .then((res) => {
        if (active && res && Array.isArray(res.hotspots)) {
          setSurroundingData(res.hotspots);
        }
      })
      .catch(() => {
        if (active) {
          setSurroundingData(null);
        }
      })
      .finally(() => {
        if (active) {
          setSurroundingLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [polygonId, bufferKm, isCustomRangeActive, customStartDate, customEndDate, dashboardTimeRange]);

  // Titik hotspot aktif untuk peta, tabel deteksi, dan pemutar waktu (timeline):
  const activeHotspots = useMemo(() => {
    if (surroundingData && surroundingData.length > 0) {
      const mapped = surroundingData.map(mapSurroundingToDashboardHotspot);
      const filtered = includeSurrounding ? mapped : mapped.filter((h) => h.is_inside !== false);
      return filtered.sort(
        (a, b) => new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime()
      );
    }
    return kpsHotspots;
  }, [surroundingData, includeSurrounding, kpsHotspots]);

  useEffect(() => {
    if (hotspotPolygonId === null && !agency) {
      setDetail(null);
      setLoading(false);
      setError(null);
      return;
    }

    let active = true;
    setLoading(true);
    setError(null);
    setDetail(null);

    // Jika ID polygon sudah diketahui, ambil langsung berdasarkan ID.
    // Jika KPS dibuka tanpa titik hotspot aktif (misal dari Tutupan Lahan, Early Warning, atau URL),
    // lakukan lookup ke endpoint /by-agency berdasarkan nama lembaga.
    const url =
      hotspotPolygonId !== null
        ? `/api/polygons/${hotspotPolygonId}`
        : `/api/polygons/by-agency?agency=${encodeURIComponent(agency)}`;

    authFetch(url)
      .then((response) => {
        if (!response.ok) {
          throw new Error(
            response.status === 404
              ? "Polygon KPS ini tidak ditemukan."
              : "Gagal memuat data polygon."
          );
        }
        return response.json() as Promise<PolygonDetail>;
      })
      .then((payload) => {
        if (active) {
          setDetail(payload);
        }
      })
      .catch((err: unknown) => {
        if (active) {
          setError(err instanceof Error ? err.message : "Gagal memuat data polygon.");
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [hotspotPolygonId, agency]);

  // Fetch khusus halaman ini untuk rentang kustom -- lepas dari filter waktu
  // dashboard. Discope ke layer dataset KPS ini (`detail.layer_key`, PS atau
  // Hutan Adat) lalu disaring per-agency di `kpsHotspots` di atas, sama
  // seperti cara `hotspots` dari dashboard sudah diperlakukan.
  useEffect(() => {
    if (!isCustomRangeActive || !detail?.layer_key) {
      setCustomHotspots(null);
      setCustomLoading(false);
      setCustomError(null);
      return;
    }

    let active = true;
    setCustomLoading(true);
    setCustomError(null);

    api
      .getHotspots({
        start_at: wibDateBoundaryIso(customStartDate, false),
        end_at: wibDateBoundaryIso(customEndDate, true),
        satellites: SATELLITE_OPTIONS.map((option) => option.value),
        active_layers: [detail.layer_key],
        view: "full"
      })
      .then((response) => {
        if (!active) return;
        setCustomHotspots(response.hotspots.map(mapHotspotRecordToDashboardHotspot));
      })
      .catch(() => {
        if (!active) return;
        setCustomHotspots([]);
        setCustomError("Gagal memuat data hotspot untuk rentang ini.");
      })
      .finally(() => {
        if (active) {
          setCustomLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [isCustomRangeActive, customStartDate, customEndDate, detail?.layer_key]);

  // Luas kebakaran (overlay resmi KLHK) untuk polygon ini. Sengaja dibiarkan
  // gagal diam-diam: rekapnya terbit tidak dengan jadwal tetap, jadi KPS
  // yang datanya belum dihitung adalah kondisi normal -- bukan error yang
  // perlu ditampilkan sebagai kegagalan halaman.
  const [burnedAreas, setBurnedAreas] = useState<BurnedAreaRow[]>([]);
  // Luas UNIK (ST_Union server-side) -- beda dari menjumlahkan burned_area_ha
  // per bulan, yang menghitung ganda lahan yang terbakar lebih dari sekali
  // dalam setahun. Pada satu KPS di Bengkalis selisihnya 536 ha (22%), dan
  // pada dua KPS lain penjumlahan bulanannya bahkan melebihi luas kawasan
  // itu sendiri -- mustahil secara fisik. null = belum ada geometry
  // tersimpan (jatuh kembali ke penjumlahan bulanan, dilabeli sebagai
  // akumulasi kejadian, bukan luas area).
  const [uniqueHa, setUniqueHa] = useState<number | null>(null);
  const [burnedGeometry, setBurnedGeometry] = useState<BurnedAreaFeatureCollection | null>(null);
  // Estimasi mandiri Sentinel-2 untuk KPS ini (lihat S2BurnedRow).
  const [s2BurnedRows, setS2BurnedRows] = useState<S2BurnedRow[]>([]);
  const [s2BurnedGeometry, setS2BurnedGeometry] = useState<S2BurnedFeatureCollection | null>(null);
  // Footprint Sentinel-2 lintas bulan tanpa hitung ganda (server) -- padanan
  // `uniqueHa` rekap Kementerian Kehutanan di atas.
  const [s2UniqueHa, setS2UniqueHa] = useState<number | null>(null);

  useEffect(() => {
    if (polygonId === null) {
      setBurnedAreas([]);
      setUniqueHa(null);
      setBurnedGeometry(null);
      setS2BurnedRows([]);
      setS2BurnedGeometry(null);
      setS2UniqueHa(null);
      return;
    }

    let active = true;
    // Difilter di server (polygon_ids), bukan unduh semua lalu saring di sini --
    // tabelnya bisa puluhan ribu baris kalau seluruh KPS sudah dihitung.
    authFetch(`/api/burned-area/summary?polygon_ids=${polygonId}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: { rows?: BurnedAreaRow[]; unique_ha?: number | null } | null) => {
        if (!active || !payload?.rows) {
          return;
        }
        setBurnedAreas(payload.rows);
        setUniqueHa(payload.unique_ha ?? null);
      })
      .catch(() => {
        /* diamkan -- lihat komentar di atas */
      });

    authFetch(`/api/burned-area/geometry?polygon_ids=${polygonId}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: BurnedAreaFeatureCollection | null) => {
        if (active && payload?.features?.length) {
          setBurnedGeometry(payload);
        }
      })
      .catch(() => {
        /* diamkan -- lihat komentar di atas */
      });

    // Estimasi mandiri Sentinel-2 -- juga dibiarkan gagal diam-diam: KPS yang
    // belum dihitung / benar-benar tidak terbakar adalah kondisi normal.
    authFetch(`/api/burned-area/s2-summary?polygon_ids=${polygonId}`)
      .then((response) => (response.ok ? response.json() : null))
      .then(
        (payload: { rows?: S2BurnedRow[]; geometry?: S2BurnedFeatureCollection; unique_ha?: number | null } | null) => {
          if (!active || !payload) {
            return;
          }
          setS2BurnedRows(payload.rows ?? []);
          setS2BurnedGeometry(payload.geometry?.features?.length ? payload.geometry : null);
          setS2UniqueHa(payload.unique_ha ?? null);
        }
      )
      .catch(() => {
        /* diamkan */
      });

    return () => {
      active = false;
    };
  }, [polygonId]);

  // Luas & poligon bekas terbakar (Sentinel-2 DAN Kementerian Kehutanan) SENGAJA
  // TIDAK ikut saringan rentang waktu -- keduanya rekap/estimasi periodik yang
  // harus selalu tampil utuh di kartu Detail KPS, apa pun rentang hotspot yang
  // dipilih (keputusan user). Yang mengikuti rentang cuma titik hotspot.
  const effectiveS2Burned = s2BurnedRows;
  const effectiveS2Geometry = s2BurnedGeometry;

  const s2BurnedStats = useMemo(() => {
    if (effectiveS2Burned.length === 0) {
      return null;
    }
    const sorted = [...effectiveS2Burned].sort((a, b) => b.year - a.year || b.month - a.month);
    // Jumlah mentah per bulan menghitung ganda area yang terdeteksi di >1
    // bulan (bekas Agustus yang masih terlihat di September, dst.) -- jadi
    // tampilkan footprint dari server (`unique_ha`, potongan per bulan-pertama-
    // terdeteksi), sama seperti kartu Kemenhut memakai `uniqueHa`. Jumlah
    // mentah cuma jadi cadangan kalau server belum mengirim `unique_ha`.
    const accumulatedHa = effectiveS2Burned.reduce((sum, row) => sum + (row.area_ha ?? 0), 0);
    const displayHa = s2UniqueHa !== null ? s2UniqueHa : accumulatedHa;
    const totalHotspot = effectiveS2Burned.reduce((sum, row) => sum + (row.hotspot_count_month ?? 0), 0);
    return {
      accumulatedHa,
      displayHa,
      doubleCountedHa: Math.max(0, accumulatedHa - displayHa),
      latest: sorted[0],
      months: sorted,
      anyHotspot: effectiveS2Burned.some((row) => row.has_hotspot),
      totalHotspot,
      multiMonth: new Set(effectiveS2Burned.map((row) => `${row.year}-${row.month}`)).size > 1
    };
  }, [effectiveS2Burned, s2UniqueHa]);

  // Periode yang tampil di peta Detail KPS -- dasar warna per bulan
  // (lib/s2Periods.ts), SAMA dengan warna di Live Map.
  const s2Periods = useMemo(
    () => periodsFromPieces(effectiveS2Burned.map((row) => ({ year: row.year, month: row.month }))),
    [effectiveS2Burned]
  );

  // Rekap resmi Kementerian Kehutanan: seluruh riwayat, tanpa saringan rentang
  // (lihat catatan di effectiveS2Burned). Angka & poligon selalu penuh.
  const effectiveBurnedAreas = burnedAreas;
  const effectiveBurnedGeometry = burnedGeometry;

  const burnedAreaStats = useMemo(() => {
    if (effectiveBurnedAreas.length === 0) {
      return null;
    }
    const accumulatedHa = effectiveBurnedAreas.reduce((sum, row) => sum + (row.burned_area_ha ?? 0), 0);
    const sorted = [...effectiveBurnedAreas].sort(
      (a, b) => b.year - a.year || b.month - a.month
    );
    // Selalu seluruh riwayat sekarang -> pakai uniqueHa (ST_Union server) kalau
    // ada; kalau KPS belum punya geometry tersimpan, jatuh ke akumulasi bulanan.
    const displayHa = uniqueHa !== null ? uniqueHa : accumulatedHa;
    const isAccumulated = uniqueHa === null;
    // Periode (bulan) TERPISAH KPS ini tercatat terbakar -- beda dari
    // `burnedAreas.length`/`months.length` yang bisa lebih dari satu baris
    // untuk bulan yang sama (mis. beberapa bidang bekas terbakar sekaligus).
    const periodeTerbakar = new Set(effectiveBurnedAreas.map((row) => `${row.year}-${row.month}`)).size;
    return { displayHa, isAccumulated, latest: sorted[0], months: sorted, periodeTerbakar };
  }, [effectiveBurnedAreas, uniqueHa]);

  const stats = useMemo(() => {
    let tinggi = 0;
    let sedang = 0;
    let rendah = 0;
    let confTinggi = 0;
    let confSedang = 0;
    let confRendah = 0;
    let insideCount = 0;
    let outsideCount = 0;
    const satellites = new Set<string>();

    activeHotspots.forEach((hotspot) => {
      const frp = hotspot.frp ?? 0;
      if (frp > 30) {
        tinggi += 1;
      } else if (frp >= 10) {
        sedang += 1;
      } else {
        rendah += 1;
      }

      const conf = getConfidenceCategory(hotspot);
      if (conf === "Tinggi") {
        confTinggi += 1;
      } else if (conf === "Sedang") {
        confSedang += 1;
      } else {
        confRendah += 1;
      }

      if (hotspot.is_inside === false) {
        outsideCount += 1;
      } else {
        insideCount += 1;
      }
      satellites.add(hotspot.source);
    });

    return {
      total: activeHotspots.length,
      insideCount,
      outsideCount,
      tinggi,
      sedang,
      rendah,
      confTinggi,
      confSedang,
      confRendah,
      satellites: Array.from(satellites)
    };
  }, [activeHotspots]);

  // Saring hotspot aktif berdasarkan filter tingkat keyakinan (Confidence NASA)
  const displayedHotspots = useMemo(() => {
    if (!confidenceFilter) return activeHotspots;
    return activeHotspots.filter((h) => getConfidenceCategory(h) === confidenceFilter);
  }, [activeHotspots, confidenceFilter]);

  // Deteksi yang sedang ditelaah di bawah -- default ke yang paling baru,
  // tapi user bisa ketuk baris lain di "Daftar Deteksi Hotspot".
  const [selectedDetectionId, setSelectedDetectionId] = useState<string | null>(null);
  const [detectionPage, setDetectionPage] = useState(1);

  // Reset halaman deteksi saat filter keyakinan berubah
  useEffect(() => {
    setDetectionPage(1);
  }, [confidenceFilter]);

  const detectionTotalPages = Math.max(1, Math.ceil(displayedHotspots.length / DETECTION_PAGE_SIZE));
  const pagedKpsHotspots = displayedHotspots.slice(
    (detectionPage - 1) * DETECTION_PAGE_SIZE,
    detectionPage * DETECTION_PAGE_SIZE
  );
  const selectedDetection = useMemo(
    () => displayedHotspots.find((hotspot) => hotspot.id === selectedDetectionId) ?? displayedHotspots[0] ?? null,
    [displayedHotspots, selectedDetectionId]
  );

  const comparison = useMemo(
    () => buildComparison(hotspots, selectedDetection),
    [hotspots, selectedDetection]
  );

  // Titik hotspot & polygon bekas terbakar HARUS berbagi satu Pane/renderer
  // Leaflet yang sama. Canvas renderer memasang listener klik langsung di
  // elemen <canvas>-nya sendiri (bukan di peta) -- kalau keduanya dipisah ke
  // Pane berbeda (seperti sebelumnya), Pane dengan z-index lebih tinggi
  // menutupi Pane di bawahnya secara utuh di DOM, sehingga SEMUA klik di area
  // itu tertelan oleh canvas teratas walau tidak ada bentuk tergambar di titik
  // itu -- polygon bekas terbakar di Pane bawah jadi TIDAK PERNAH bisa diklik
  // sama sekali, bukan cuma tertutup separuh. Menyatukan renderer membuat
  // Leaflet memilih target klik lewat uji geometri tiap bentuk (lingkaran
  // kecil vs polygon besar), bukan lewat susunan DOM.
  //
  // Supaya urutan gambar (dan karenanya prioritas klik) tetap deterministik
  // walau data bekas terbakar datang belakangan lewat fetch async, titik
  // hotspot selalu dipaksa `bringToFront()` ulang tiap kali daftarnya atau
  // geometry bekas terbakar berubah -- tanpa ini, urutan menang bisa terbalik
  // tergantung siapa yang lebih dulu selesai fetch.
  // Canvas tunggal berbagi untuk semua layer di Pane `kps-interaktif` (polygon
  // bekas terbakar + titik hotspot). `tolerance: 12` menaikkan radius uji-klik
  // titik ~6-7px jadi ~18px supaya bisa di-tap di HP.
  const fireCanvasRenderer = useMemo(
    () => buildLeafletCanvas({ pane: "kps-interaktif", tolerance: 18 }),
    [],
  );
  // react-leaflet <GeoJSON> tidak mengetik prop `renderer` tapi meneruskannya
  // ke L.geoJSON -> L.Polygon. Spread lewat objek any.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fireRendererProp: any = { renderer: fireCanvasRenderer };

  const hotspotLayerGroupRef = useRef<LLayerGroup | null>(null);
  useEffect(() => {
    const group = hotspotLayerGroupRef.current;
    if (!group) {
      return;
    }
    group.eachLayer((layer) => {
      if ("bringToFront" in layer && typeof layer.bringToFront === "function") {
        layer.bringToFront();
      }
    });
  }, [displayedHotspots, effectiveBurnedGeometry, effectiveS2Geometry]);

  // ---- Pemutar waktu (timeline animasi) -- atas displayedHotspots
  // (mencakup titik dalam kawasan dan titik di zona penyangga luar).
  const markerRefs = useRef(new Map<string, LCircleMarker>());
  const registerMarker = useCallback((id: string, layer: LCircleMarker | null) => {
    if (layer) markerRefs.current.set(id, layer);
    else markerRefs.current.delete(id);
  }, []);

  const [timelineOn, setTimelineOn] = useState(false);
  const [mapStyle, setMapStyle] = useState<"dark" | "satellite">("dark");
  // Lapisan asap: semua MATI di awal (opt-in).
  const smoke = useSmokeLayers();
  // Panel info kiri sekarang mengambang DI ATAS peta full-bleed, bukan
  // kolom grid terpisah (redesign ala Apple Maps Directions, diskusi user
  // 2026-09-12) -- bisa ditutup total supaya peta dapat seluruh lebar/
  // tinggi kalau user mau fokus ke peta.
  const [isInfoOpen, setIsInfoOpen] = useState(true);
  const timelineEnabled = timelineOn && displayedHotspots.length > 0;
  const timeline = useHotspotTimeline(displayedHotspots, { enabled: timelineEnabled });

  useEffect(() => {
    const refs = markerRefs.current;
    if (!timelineEnabled) {
      refs.forEach((layer) => applyMarkerOpacity(layer, 1));
      return;
    }
    refs.forEach((layer, id) => {
      const b = timeline.bucketIndexById.get(id) ?? 0;
      applyMarkerOpacity(layer, opacityForBucket(timeline.playheadIndex, b));
    });
  }, [timelineEnabled, timeline.playheadIndex, timeline.bucketIndexById, displayedHotspots]);

  // ---- Ekspor & Unduh Animasi (GIF / Video)
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const customStartInputRef = useRef<HTMLInputElement | null>(null);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);

  const handleStartExport = async (
    format: "gif" | "webm",
    speedMs: number,
    onProgress: (current: number, total: number, statusText: string) => void,
    signal: AbortSignal
  ) => {
    const container = mapContainerRef.current;
    if (!container) {
      throw new Error("Elemen peta tidak ditemukan");
    }

    setTimelineOn(true);

    const originalPlayhead = timeline.playheadIndex;
    const totalFrames = timeline.buckets.length;
    const kpsTitle = detail?.lembaga || agency;
    const locationParts = [detail?.nama_desa, detail?.nama_kec, detail?.nama_kab, detail?.nama_prov]
      .filter(Boolean)
      .join(", ");
    const luasHa = detail?.luas_final ? Number(detail.luas_final) : null;

    // Label rentang waktu analisis (misal: "01 Sep 2026 s/d 07 Sep 2026 (WIB)" atau "6 Sep 2026, 01:00 WIB – 7 Sep 2026, 23:00 WIB")
    let dateRangeLabel = "";
    if (isCustomRangeActive && customStartDate && customEndDate) {
      dateRangeLabel = `${customStartDate} s/d ${customEndDate} (WIB)`;
    } else if (timeline.buckets.length > 0) {
      const firstB = timeline.buckets[0];
      const lastB = timeline.buckets[timeline.buckets.length - 1];
      const startStr = bucketLabelWIB(firstB.start, timeline.bucketMs);
      const endStr = bucketLabelWIB(lastB.end, timeline.bucketMs);
      dateRangeLabel = `${startStr} – ${endStr}`;
    } else {
      dateRangeLabel = "Rentang Waktu Dashboard";
    }

    const stepToFrame = async (frameIndex: number) => {
      timeline.seek(frameIndex);
      const refs = markerRefs.current;
      refs.forEach((layer, id) => {
        const b = timeline.bucketIndexById.get(id) ?? 0;
        applyMarkerOpacity(layer, opacityForBucket(frameIndex, b));
      });
    };

    const getOverlayInfo = (frameIndex: number) => {
      const bucket = timeline.buckets[frameIndex];
      let activeCount = 0;
      let insideCount = 0;
      let outsideCount = 0;
      activeHotspots.forEach((h) => {
        const b = timeline.bucketIndexById.get(h.id);
        if (b !== undefined && opacityForBucket(frameIndex, b) > 0.05) {
          activeCount += 1;
          if (h.is_inside === false) outsideCount += 1;
          else insideCount += 1;
        }
      });

      return {
        title: kpsTitle,
        subtitle: locationParts ? `${locationParts} • Luas: ${luasHa ? luasHa.toLocaleString() : "-"} Ha` : undefined,
        dateRangeLabel,
        timeLabel: bucket ? bucketLabelWIB(bucket.start, timeline.bucketMs) : "WIB",
        activeCount,
        insideCount,
        outsideCount,
        bufferKm,
        frameIndex,
        totalFrames
      };
    };

    try {
      let blob: Blob;
      if (format === "gif") {
        blob = await exportToGif({
          mapContainer: container,
          totalFrames,
          stepToFrame,
          getOverlayInfo,
          delayMs: speedMs,
          onProgress,
          signal
        });
      } else {
        blob = await exportToVideo({
          mapContainer: container,
          totalFrames,
          stepToFrame,
          getOverlayInfo,
          delayMs: speedMs,
          onProgress,
          signal
        });
      }

      const dateStr = getTodayWIB();
      const safeTitle = kpsTitle.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 30);
      const ext = extensionForExportBlob(blob);
      const filename = `Animasi_Hotspot_${safeTitle}_${dateStr}.${ext}`;
      downloadBlob(blob, filename);
    } finally {
      timeline.seek(originalPlayhead);
      const refs = markerRefs.current;
      refs.forEach((layer, id) => {
        const b = timeline.bucketIndexById.get(id) ?? 0;
        applyMarkerOpacity(layer, opacityForBucket(originalPlayhead, b));
      });
    }
  };

  return (
    <div className="kps-detail">
      <header className="kps-detail-header">
        <button type="button" className="kps-detail-back" onClick={onClose}>
          <ArrowLeft size={16} />
          Kembali ke Matriks Data
        </button>
        <div className="kps-detail-title-row">
          <h2 className="kps-detail-title">{detail?.lembaga || agency}</h2>
          <button
            type="button"
            className="matrix-btn matrix-btn--primary"
            onClick={() => onExportPdf({ agency })}
            disabled={isExportingPdf}
          >
            <Download size={14} />
            {isExportingPdf ? "Mengunduh PDF..." : "Unduh Laporan Lembaga (PDF)"}
          </button>
        </div>
      </header>

      <section className="panel kps-detail-time-filter" style={{ marginBottom: "1rem" }}>
        <p className="filter-group-label">Filter Waktu Halaman Ini</p>
        <div className="filter-preset-grid" style={{ marginBottom: "0.65rem" }}>
          {HOTSPOT_DAY_PRESETS.map((preset) => (
            <button
              key={preset.value}
              type="button"
              className={`chip chip--button filter-preset-btn${
                isTimePresetActive(preset.hours) ? " chip--active" : ""
              }`}
              onClick={() => applyTimePreset(preset.hours)}
            >
              <span>{preset.label}</span>
            </button>
          ))}
          {/* "Custom" di sini BUKAN trigger applyTimePreset (tidak ada rentang
              tetap untuk "custom" -- lihat komentar HOTSPOT_DAY_PRESETS di
              atas) -- ini chip STATUS: aktif kalau tanggal Dari/Ke terisi
              tapi TIDAK cocok rentang preset mana pun. Klik memfokuskan
              input "Dari" supaya tetap terasa seperti tombol yang berguna,
              bukan sekadar label mati. */}
          <button
            key={CUSTOM_TIME_PRESET.value}
            type="button"
            className={`chip chip--button filter-preset-btn${
              isCustomRangeActive && !HOTSPOT_DAY_PRESETS.some((preset) => isTimePresetActive(preset.hours))
                ? " chip--active"
                : ""
            }`}
            onClick={() => customStartInputRef.current?.focus()}
          >
            <span>{CUSTOM_TIME_PRESET.label}</span>
          </button>
        </div>
        <div className="filter-date-grid">
          <label className="field">
            <span>Dari</span>
            <input
              ref={customStartInputRef}
              type="date"
              className="filter-date-input"
              value={customStartDate}
              onChange={(event) => setCustomStartDate(event.currentTarget.value)}
            />
          </label>
          <label className="field">
            <span>Ke</span>
            <input
              type="date"
              className="filter-date-input"
              value={customEndDate}
              onChange={(event) => setCustomEndDate(event.currentTarget.value)}
            />
          </label>
        </div>
        <p className="help-copy" style={{ marginTop: "0.5rem" }}>
          {customError
            ? customError
            : !isCustomRangeActive
              ? "Mengikuti rentang waktu dashboard saat ini."
              : customLoading
                ? "Memuat data untuk rentang ini..."
                : "Rentang kustom ini hanya menyaring titik hotspot. Luas & poligon bekas terbakar (Sentinel-2 & Kementerian Kehutanan) tetap tampil penuh."}
        </p>
        {isCustomRangeActive && (
          <button
            type="button"
            className="kps-detail-back"
            style={{ marginTop: "0.6rem" }}
            onClick={() => {
              setCustomStartDate("");
              setCustomEndDate("");
            }}
          >
            Kembali ke rentang dashboard
          </button>
        )}
      </section>

      {error ? <p className="toast-error toast-error--inline">{error}</p> : null}

      <div className="kps-detail-body">
        {isInfoOpen ? (
        <aside className="kps-detail-info panel">
          <div className="kps-detail-info-header">
            <span className="kps-detail-info-header__label">Info KPS</span>
            <button
              type="button"
              className="kps-detail-info-close"
              onClick={() => setIsInfoOpen(false)}
              title="Tutup panel info -- lihat peta penuh"
              aria-label="Tutup panel info"
            >
              <X size={15} />
            </button>
          </div>
          {loading ? (
            <p className="help-copy">Memuat informasi KPS...</p>
          ) : detail ? (
            <dl className="kps-detail-fields">
              {INFO_FIELDS.map(([label, key]) => {
                const value = detail[key];
                if (!value) {
                  return null;
                }
                return (
                  <div key={key}>
                    <dt>{label}</dt>
                    <dd>{String(value)}</dd>
                  </div>
                );
              })}
            </dl>
          ) : (
            <p className="help-copy">Polygon KPS ini belum terhubung ke data spasial.</p>
          )}

          {detail?.gambut && (
            <div
              className="kps-detail-gambut-card"
              style={{ marginTop: "0.75rem", paddingTop: "0.75rem", borderTop: "1px solid rgba(255,255,255,0.08)" }}
            >
              <div className="control-metric">
                <span>Kawasan gambut (FEG):</span>
                <strong style={{ color: "#22c55e" }}>
                  {formatNumber(Math.round(detail.gambut.total_ha * 10) / 10)} Ha
                  {detail.luas_final
                    ? ` (${Math.min(100, Math.round((detail.gambut.total_ha / Number(detail.luas_final)) * 100))}%)`
                    : ""}
                </strong>
              </div>
              <p className="help-copy" style={{ marginTop: "0.35rem", display: "flex", flexWrap: "wrap", gap: "0.6rem" }}>
                {Object.entries(detail.gambut.by_fungsi)
                  .sort(([, a], [, b]) => b - a)
                  .map(([fungsi, ha]) => (
                    <span key={fungsi} style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
                      <span
                        style={{
                          width: "0.6rem",
                          height: "0.6rem",
                          borderRadius: "9999px",
                          background: fungsi === "Lindung" ? "#14b8a6" : "#a16207",
                          display: "inline-block"
                        }}
                      />
                      {fungsi} {formatNumber(Math.round(ha * 10) / 10)} Ha
                    </span>
                  ))}
              </p>
              <p className="help-copy" style={{ marginTop: "0.3rem", fontSize: "0.72rem" }}>
                {detail.gambut.geometry
                  ? "Bentuk kawasan ditampilkan di peta (warna sesuai fungsi di atas)."
                  : "Bentuk kawasan tidak tersedia untuk ditampilkan di peta."}
                {" "}Sumber: Peta Fungsi Ekosistem Gambut (FEG) 1:250.000, KLHK.
              </p>
            </div>
          )}

          {detail?.kph && detail.kph.length > 0 && (
            <div
              className="kps-detail-kph-card"
              style={{ marginTop: "0.75rem", paddingTop: "0.75rem", borderTop: "1px solid rgba(255,255,255,0.08)" }}
            >
              <div className="control-metric">
                <span>Wilayah KPH:</span>
                <strong>{detail.kph.length} unit KPH</strong>
              </div>
              {detail.kph.map((unit) => (
                <p key={`${unit.jenis_kph}|${unit.nama_kph ?? ""}|${unit.unit_kph}`} className="help-copy" style={{ marginTop: "0.35rem" }}>
                  <span style={{ display: "block" }}>
                    {unit.nama_kph
                      ? `${unit.jenis_kph} ${unit.nama_kph} (${unit.unit_kph})`
                      : `${unit.jenis_kph} ${unit.unit_kph}`}
                  </span>
                  <span style={{ display: "block" }}>
                    {Math.min(100, Math.round(unit.persen))}% · {formatNumber(Math.round(unit.luas_ha * 10) / 10)} Ha
                  </span>
                </p>
              ))}
              <p className="help-copy" style={{ marginTop: "0.3rem", fontSize: "0.72rem" }}>
                Sumber: IGT KPHP/KPHL Kementerian Kehutanan, data per Juli 2024.
              </p>
            </div>
          )}

          {/* Panel Kontrol Hotspot Sekitar Kawasan (Buffer) */}
          <div className="kps-detail-buffer-card">
            <div className="kps-detail-buffer-header">
              <div className="kps-detail-buffer-title">
                <ShieldAlert size={15} style={{ color: "#f59e0b" }} />
                <span>Analisis Zona Penyangga (Buffer Luar)</span>
              </div>
              <label className="buffer-toggle-switch" title="Aktifkan analisis titik hotspot di luar poligon KPS (zona penyangga)">
                <input
                  type="checkbox"
                  checked={includeSurrounding}
                  onChange={(e) => setIncludeSurrounding(e.target.checked)}
                />
                <span className="buffer-toggle-slider" />
              </label>
            </div>
            <p className="help-copy" style={{ fontSize: "0.76rem", margin: "0.25rem 0 0.5rem" }}>
              Fitur analisis: pantau hotspot di luar batas kawasan untuk peringatan dini arah rambatan api.
            </p>
            {includeSurrounding && (
              <div className="kps-detail-buffer-radius-row">
                <span className="buffer-radius-label">Radius Buffer:</span>
                <div className="buffer-radius-options">
                  {[2.0, 5.0, 10.0].map((r) => (
                    <button
                      key={r}
                      type="button"
                      className={`buffer-radius-btn${bufferKm === r ? " buffer-radius-btn--active" : ""}`}
                      onClick={() => setBufferKm(r)}
                      disabled={surroundingLoading}
                    >
                      {r} km
                    </button>
                  ))}
                </div>
              </div>
            )}
            {surroundingLoading ? (
              <p className="help-copy" style={{ fontSize: "0.74rem", color: "#f59e0b", marginTop: "0.35rem" }}>
                Memindai titik sekitar kawasan...
              </p>
            ) : surroundingData ? (
              <div className="buffer-summary-badge" style={{ marginTop: "0.4rem" }}>
                {includeSurrounding ? (
                  <span style={{ fontSize: "0.76rem", color: "#d1d5db" }}>
                    Terdeteksi <strong style={{ color: "#f59e0b" }}>{stats.outsideCount}</strong> titik luar kawasan ({bufferKm} km)
                  </span>
                ) : (
                  <span style={{ fontSize: "0.74rem", color: "#6b7280" }}>
                    Zona penyangga nonaktif (hanya titik di dalam poligon KPS)
                  </span>
                )}
              </div>
            ) : null}
          </div>

          <div className="kps-detail-stats">
            <div className="control-metric">
              <span>Total hotspot terpantau:</span>
              <strong>{includeSurrounding ? stats.total : stats.insideCount}</strong>
            </div>
            {includeSurrounding && (
              <div className="control-metric" style={{ marginTop: "0.25rem" }}>
                <span style={{ color: "#f59e0b" }}>Hotspot sekitar luar ({bufferKm} km):</span>
                <strong style={{ color: "#f59e0b" }}>{stats.outsideCount}</strong>
              </div>
            )}
            {includeSurrounding && stats.outsideCount > 0 && (
              <div style={{ fontSize: "0.76rem", color: "#9ca3af", margin: "0.2rem 0 0.4rem" }}>
                Total gabungan (analisis): <strong style={{ color: "#E7E6C2" }}>{stats.total}</strong>
              </div>
            )}
            {stats.total > 0 && (
              <div className="kps-detail-frp-breakdown">
                <div>
                  <span style={{ color: "#ef4444" }}>■</span> Tinggi <strong>{stats.tinggi}</strong>
                </div>
                <div>
                  <span style={{ color: "#f59e0b" }}>■</span> Sedang <strong>{stats.sedang}</strong>
                </div>
                <div>
                  <span style={{ color: "#3b82f6" }}>■</span> Rendah <strong>{stats.rendah}</strong>
                </div>
              </div>
            )}
            {stats.satellites.length > 0 && (
              <p className="help-copy">Satelit: {stats.satellites.join(", ")}</p>
            )}

            {stats.total > 0 && (
              <div className="kps-detail-conf-filters">
                <span className="filter-group-label" style={{ marginBottom: "0.2rem" }}>
                  Filter Tingkat Keyakinan (NASA)
                </span>
                <div className="kps-detail-conf-btn-group" role="group" aria-label="Filter Keyakinan">
                  <button
                    type="button"
                    className={`kps-conf-btn${confidenceFilter === "" ? " kps-conf-btn--active" : ""}`}
                    onClick={() => setConfidenceFilter("")}
                  >
                    Semua ({stats.total})
                  </button>
                  <button
                    type="button"
                    className={`kps-conf-btn${confidenceFilter === "Tinggi" ? " kps-conf-btn--active" : ""}`}
                    onClick={() => setConfidenceFilter(confidenceFilter === "Tinggi" ? "" : "Tinggi")}
                    title="Keyakinan Tinggi (VIIRS high, MODIS > 80%)"
                  >
                    <span style={{ color: "#ef4444" }}>●</span> Tinggi ({stats.confTinggi})
                  </button>
                  <button
                    type="button"
                    className={`kps-conf-btn${confidenceFilter === "Sedang" ? " kps-conf-btn--active" : ""}`}
                    onClick={() => setConfidenceFilter(confidenceFilter === "Sedang" ? "" : "Sedang")}
                    title="Keyakinan Sedang (VIIRS nominal, MODIS 30-80%)"
                  >
                    <span style={{ color: "#f59e0b" }}>●</span> Sedang ({stats.confSedang})
                  </button>
                  <button
                    type="button"
                    className={`kps-conf-btn${confidenceFilter === "Rendah" ? " kps-conf-btn--active" : ""}`}
                    onClick={() => setConfidenceFilter(confidenceFilter === "Rendah" ? "" : "Rendah")}
                    title="Keyakinan Rendah (VIIRS low, MODIS < 30%)"
                  >
                    <span style={{ color: "#3b82f6" }}>●</span> Rendah ({stats.confRendah})
                  </button>
                </div>
              </div>
            )}

            {burnedAreaStats && (
              <div style={{ marginTop: "1rem", paddingTop: "0.85rem", borderTop: "1px solid rgba(255,255,255,0.08)" }}>
                <div className="control-metric">
                  <span>{burnedAreaStats.isAccumulated ? "Luas terbakar (akumulasi bulanan):" : "Luas terbakar (area unik):"}</span>
                  <strong>{formatNumber(Math.round(burnedAreaStats.displayHa * 10) / 10)} Ha</strong>
                </div>
                {burnedAreaStats.periodeTerbakar > 1 && (
                  <p className="help-copy" style={{ marginTop: "0.4rem" }}>
                    <span
                      className={`confidence-pill confidence-pill--freq-${
                        burnedAreaStats.periodeTerbakar >= 4 ? "tinggi" : "sedang"
                      }`}
                    >
                      Terbakar berulang &middot; {burnedAreaStats.periodeTerbakar}&times; periode
                    </span>
                  </p>
                )}
                {burnedAreaStats.isAccumulated && (
                  <p className="help-copy" style={{ marginTop: "0.3rem", color: "#f59e0b" }}>
                    Jumlah angka per bulan -- lahan yang terbakar lebih dari sekali
                    ikut terhitung berulang. Belum ada jejak area tersimpan untuk
                    menghitung luas unik yang sesungguhnya.
                  </p>
                )}
                <p className="help-copy" style={{ marginTop: "0.4rem" }}>
                  Terakhir dihitung: {MONTH_LABELS[burnedAreaStats.latest.month - 1]}{" "}
                  {burnedAreaStats.latest.year}
                </p>
                {burnedAreaStats.months.length > 1 && (
                  <div style={{ marginTop: "0.5rem", display: "flex", flexDirection: "column", gap: "0.2rem" }}>
                    {burnedAreaStats.months.slice(0, 6).map((row) => (
                      <div
                        key={`${row.year}-${row.month}`}
                        style={{ display: "flex", justifyContent: "space-between", fontSize: "0.78rem", color: "#9ca3af" }}
                      >
                        <span>
                          {MONTH_LABELS[row.month - 1]} {row.year}
                        </span>
                        <span>{formatNumber(Math.round(row.burned_area_ha * 10) / 10)} Ha</span>
                      </div>
                    ))}
                  </div>
                )}
                {effectiveBurnedGeometry && effectiveBurnedGeometry.features.length > 0 && (
                  <p className="help-copy" style={{ marginTop: "0.5rem", display: "flex", alignItems: "center", gap: "0.4rem" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "12px",
                        height: "12px",
                        background: "rgba(220,38,38,0.45)",
                        border: "1px solid #dc2626",
                        flexShrink: 0
                      }}
                    />
                    Area merah di peta = jejak lahan terbakar.
                  </p>
                )}
                {effectiveBurnedGeometry?.features.some((feature) => feature.properties.is_estimated) && (
                  <p className="help-copy" style={{ marginTop: "0.3rem", display: "flex", alignItems: "center", gap: "0.4rem" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "12px",
                        height: "12px",
                        borderRadius: "50%",
                        background: "rgba(220,38,38,0.25)",
                        border: "2px dashed #dc2626",
                        flexShrink: 0
                      }}
                    />
                    Lingkaran putus-putus = perkiraan lokasi, luas di bawah resolusi piksel citra.
                  </p>
                )}
                <p className="help-copy" style={{ marginTop: "0.5rem", fontSize: "0.72rem" }}>
                  Sumber: Kementerian Kehutanan — Areal Kebakaran Hutan dan Lahan (akurasi H/M, terverifikasi hotspot).
                </p>
              </div>
            )}

            {s2BurnedStats && (
              <div style={{ marginTop: "1rem", paddingTop: "0.85rem", borderTop: "1px solid rgba(255,255,255,0.08)" }}>
                <div className="control-metric">
                  <span>Estimasi bekas terbakar (Sentinel-2):</span>
                  <strong style={{ color: "#f59e0b" }}>
                    {formatNumber(Math.round(s2BurnedStats.displayHa * 10) / 10)} Ha
                  </strong>
                </div>
                <p className="help-copy" style={{ marginTop: "0.4rem" }}>
                  {s2BurnedStats.multiMonth ? "Terakhir dihitung" : "Periode"}:{" "}
                  {MONTH_LABELS[s2BurnedStats.latest.month - 1]} {s2BurnedStats.latest.year}
                  {" · "}
                  {s2BurnedStats.anyHotspot
                    ? `${s2BurnedStats.totalHotspot} titik hotspot`
                    : "tanpa titik hotspot"}
                </p>
                {s2BurnedStats.months.length > 1 && (
                  <div style={{ marginTop: "0.5rem", display: "flex", flexDirection: "column", gap: "0.2rem" }}>
                    {s2BurnedStats.months.slice(0, 6).map((row) => (
                      <div
                        key={`s2-${row.year}-${row.month}`}
                        style={{ display: "flex", justifyContent: "space-between", fontSize: "0.78rem", color: "#9ca3af" }}
                      >
                        <span style={{ display: "flex", alignItems: "center", gap: "0.35rem" }}>
                          <span
                            aria-hidden="true"
                            style={{
                              display: "inline-block",
                              width: "9px",
                              height: "9px",
                              background: s2PeriodColor(periodKey(row.year, row.month)),
                              borderRadius: "2px"
                            }}
                          />
                          {MONTH_LABELS[row.month - 1]} {row.year}
                        </span>
                        <span>{formatNumber(Math.round(row.area_ha * 10) / 10)} Ha</span>
                      </div>
                    ))}
                    {s2BurnedStats.doubleCountedHa >= 0.1 && (
                      <p className="help-copy" style={{ marginTop: "0.25rem", fontSize: "0.72rem" }}>
                        Total di atas = luas gabungan: ±
                        {formatNumber(Math.round(s2BurnedStats.doubleCountedHa * 10) / 10)} Ha terdeteksi di lebih dari
                        satu bulan dan dihitung sekali (kemungkinan bekas lama yang masih terlihat, bukan kebakaran baru).
                      </p>
                    )}
                  </div>
                )}
                {effectiveS2Geometry && effectiveS2Geometry.features.length > 0 && (
                  <p className="help-copy" style={{ marginTop: "0.5rem", display: "flex", alignItems: "center", gap: "0.4rem" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "12px",
                        height: "12px",
                        background: `${s2PeriodColor(s2Periods[0] ?? "")}59`,
                        border: `1px dashed ${s2PeriodColor(s2Periods[0] ?? "")}`,
                        flexShrink: 0
                      }}
                    />
                    {s2Periods.length > 1
                      ? "Warna di peta = bulan pertama terdeteksi; tepi tebal = terdeteksi lagi bulan berikutnya."
                      : "Area putus-putus di peta = estimasi Sentinel-2."}
                  </p>
                )}
                <p className="help-copy" style={{ marginTop: "0.5rem", fontSize: "0.72rem", color: "#f59e0b" }}>
                  Analisis mandiri sistem dari citra Sentinel-2 (indeks dNBR). Estimasi, <strong>belum
                  terverifikasi</strong> Kementerian Kehutanan — angka &amp; bentuknya bisa berbeda dari rekap resmi.
                </p>
              </div>
            )}

            {polygonId !== null && onOpenTutupanLahan && (
              <LandCoverSummaryLink polygonId={polygonId} onOpen={onOpenTutupanLahan} />
            )}
          </div>
        </aside>
        ) : (
          <button
            type="button"
            className="kps-detail-info-reopen"
            onClick={() => setIsInfoOpen(true)}
            title="Buka panel info KPS"
            aria-label="Buka panel info KPS"
          >
            <Info size={14} />
            <span>Info KPS</span>
          </button>
        )}

        <div className="kps-detail-map" ref={mapContainerRef}>
          <div className="kps-detail-top-actions">
            <div
              className="basemap-switcher basemap-switcher--stacked kps-detail-basemap-switcher"
              role="group"
              aria-label="Gaya peta KPS"
            >
              <button
                type="button"
                className={mapStyle === "dark" ? "basemap-switcher-btn--active" : ""}
                onClick={() => setMapStyle("dark")}
                aria-pressed={mapStyle === "dark"}
              >
                Peta
              </button>
              <button
                type="button"
                className={mapStyle === "satellite" ? "basemap-switcher-btn--active" : ""}
                onClick={() => setMapStyle("satellite")}
                aria-pressed={mapStyle === "satellite"}
              >
                Satelit
              </button>
            </div>

            <div className="kps-detail-map-actions">
              <button
                type="button"
                className="kps-detail-action-btn kps-detail-export-btn"
                onClick={() => setIsExportModalOpen(true)}
                disabled={activeHotspots.length === 0}
                title="Unduh animasi pergerakan titik panas (GIF / Video WebM)"
              >
                <Film size={14} />
                <span><span className="kps-btn-long-text">Unduh </span>Animasi</span>
              </button>
              <button
                type="button"
                className={`kps-detail-timeline-toggle${timelineOn ? " kps-detail-timeline-toggle--active" : ""}`}
                onClick={() => setTimelineOn((current) => !current)}
                disabled={activeHotspots.length === 0}
                title={
                  timelineOn
                    ? "Tutup pemutar waktu hotspot"
                    : "Putar sebaran titik panas dari awal ke akhir rentang waktu terpilih"
                }
                aria-pressed={timelineOn}
              >
                <Clock size={14} />
                <span>Timeline</span>
              </button>
            </div>
          </div>
          <SmokeControl smoke={smoke} className="smoke-control--kps" />
          <MapContainer
            center={[-2.5, 118]}
            zoom={5}
            preferCanvas
            zoomControl={false}
            {...SMOOTH_ZOOM_MAP_PROPS}
            style={{ height: "100%", width: "100%" }}
          >
            <KeepMapSized />
            {!isMobile && !timelineOn ? <ZoomControl position="bottomright" /> : null}
            {mapStyle === "satellite" ? (
              <TileLayer
                attribution="&copy; Google Maps"
                url="https://mt{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}"
                subdomains={["0", "1", "2", "3"]}
                maxZoom={20}
                crossOrigin="anonymous"
              />
            ) : (
              <>
                <TileLayer
                  attribution="Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors"
                  url="https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}"
                  maxZoom={16}
                  crossOrigin="anonymous"
                />
                <TileLayer
                  url="https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}"
                  maxZoom={16}
                  crossOrigin="anonymous"
                />
              </>
            )}
            <SmokeMapLayers smoke={smoke} />
            {detail ? (
              <>
                <FitToPolygon geometry={detail.geometry} />
                <GeoJSON
                  data={{ type: "Feature", properties: {}, geometry: detail.geometry } as never}
                  // Batas KPS tidak punya popup maupun penangan klik. Selama ia
                  // ikut diperhitungkan, Leaflet memilih lapisan tergambar
                  // paling akhir sebagai sasaran klik -- dan karena geometri
                  // baru tiba setelah titik hotspot terpasang, polygon inilah
                  // yang menang, lalu kliknya dibuang tanpa jejak. Titik jadi
                  // terlihat mati padahal penanganya ada.
                  style={{
                    color: "#B92216",
                    weight: 3,
                    fillColor: "#B92216",
                    fillOpacity: 0.14,
                    interactive: false
                  }}
                />
                {detail.gambut?.geometry && detail.gambut.geometry.features.length > 0 && (
                  <GeoJSON
                    // Murni tampilan (keputusan user 2026-09-27) -- tidak ada
                    // popup/klik, sama seperti batas KPS di atas. Warna beda
                    // per fungsi (Lindung/Budidaya) supaya sejalan dengan
                    // rincian teks di kartu "Kawasan gambut (FEG)".
                    key={`gambut-${polygonId}`}
                    data={detail.gambut.geometry as never}
                    style={(feature) => {
                      const fungsi = (feature?.properties as { fungsi?: string } | undefined)?.fungsi;
                      const color = fungsi === "Lindung" ? "#14b8a6" : "#a16207";
                      return { color, weight: 1.5, fillColor: color, fillOpacity: 0.22, interactive: false };
                    }}
                  />
                )}
              </>
            ) : null}
            {/* Polygon bekas terbakar + titik hotspot BERBAGI satu Pane (lihat
                catatan `hotspotLayerGroupRef` di atas) supaya keduanya bisa
                sama-sama diklik -- Pane terpisah membuat canvas yang lebih
                tinggi z-index-nya menelan semua klik di Pane bawahnya,
                walaupun tidak ada bentuk tergambar di titik itu. Urutan
                gambar di sini (polygon dulu, titik belakangan + dipaksa
                bringToFront tiap render) yang menjaga titik hotspot tetap
                terlihat di atas arsiran merah, bukan lagi z-index Pane. */}
            <Pane name="kps-interaktif" style={{ zIndex: 420 }}>
              {effectiveS2Geometry && effectiveS2Geometry.features.length > 0 && (
                <GeoJSON
                  // key ikut jumlah fitur: GeoJSON react-leaflet tidak mendiff data
                  key={`s2burned-${polygonId}-${effectiveS2Geometry.features.length}`}
                  data={effectiveS2Geometry as never}
                  {...fireRendererProp}
                  // Warna per bulan pertama terdeteksi -- sama dengan Live Map
                  // (lib/s2Periods.ts).
                  style={(feature) => ({
                    ...s2PieceStyle(feature?.properties as S2BurnedFeatureCollection["features"][number]["properties"]),
                    interactive: true
                  })}
                  onEachFeature={(feature, layer) => {
                    const props = feature.properties as S2BurnedFeatureCollection["features"][number]["properties"];
                    const multi = s2Periods.length > 1;
                    const redetected = props.redetected_in ?? [];
                    const hsLine = props.has_hotspot
                      ? `Hotspot ${MONTH_LABELS[props.month - 1]}: ${props.hotspot_count_month}`
                      : "Tidak ada hotspot terdeteksi";
                    const redetectLine = redetected.length
                      ? `<div style="margin-top:4px;color:#c2410c;font-size:11px">Terdeteksi lagi di ${redetected
                          .map(periodLabel)
                          .join(", ")} — kemungkinan bekas ${periodLabel(
                          periodKey(props.year, props.month)
                        )} yang masih terlihat, bukan otomatis kebakaran baru.</div>`
                      : "";
                    layer.bindPopup(
                      `<div style="font-size:12px;font-family:sans-serif;min-width:190px">
                         <strong style="color:#b45309">Estimasi Bekas Terbakar</strong>
                         <div style="margin-top:6px">${multi ? "Pertama terdeteksi: " : ""}${
                           MONTH_LABELS[props.month - 1]
                         } ${props.year}</div>
                         <div style="margin-top:4px">Luas ${multi ? "area ini" : "estimasi"}: <strong>${formatNumber(
                           Math.round((props.piece_ha ?? props.area_ha) * 10) / 10
                         )} Ha</strong></div>
                         ${redetectLine}
                         <div style="color:#9ca3af">${hsLine}</div>
                         <div style="margin-top:6px;color:#b45309;font-size:11px">Sentinel-2 dNBR — belum terverifikasi.</div>
                       </div>`,
                      { className: "burned-popup" }
                    );
                  }}
                />
              )}
              {effectiveBurnedGeometry && effectiveBurnedGeometry.features.length > 0 && (
                <GeoJSON
                  // `key` per-polygon: GeoJSON react-leaflet tidak mendiff ulang
                  // `data` di render berikutnya, jadi remount saat ganti KPS.
                  key={`burned-${polygonId}`}
                  data={effectiveBurnedGeometry as never}
                  {...fireRendererProp}
                  style={{
                    color: "#dc2626",
                    weight: 1,
                    fillColor: "#dc2626",
                    fillOpacity: 0.45,
                    interactive: true
                  }}
                  // Baris tanpa geometry dikirim server sebagai titik centroid,
                  // is_estimated true -- digambar sebagai penanda putus-putus,
                  // bukan disamakan dengan bentuk presisi. Overlay KLHK (vektor
                  // ke vektor) selalu punya bentuk presisi, jadi jalur ini
                  // praktis tidak lagi terpakai -- dipertahankan untuk sumber
                  // data lama/masa depan yang mungkin tidak selalu bergeometri.
                  pointToLayer={(_feature, latlng) =>
                    buildLeafletCircleMarker(latlng, {
                      radius: 9,
                      color: "#dc2626",
                      weight: 2,
                      dashArray: "4 3",
                      fillColor: "#dc2626",
                      fillOpacity: 0.25,
                      renderer: fireCanvasRenderer
                    })
                  }
                  onEachFeature={(feature, layer) => {
                    const props = feature.properties as {
                      year: number;
                      month: number;
                      burned_area_ha: number;
                      is_estimated: boolean;
                    };

                    // Dibangun sebagai elemen DOM sungguhan (bukan string HTML
                    // + atribut onclick) supaya tombol "Salin koordinat" bisa
                    // pakai addEventListener asli -- lebih aman & tidak
                    // tergantung inline script diizinkan atau tidak.
                    const container = document.createElement("div");
                    container.className = "popup-card";
                    container.style.minWidth = "190px";
                    container.style.fontSize = "12px";
                    container.style.fontFamily = "sans-serif";

                    const title = document.createElement("strong");
                    title.style.color = "#dc2626";
                    title.textContent = "Area Terbakar";
                    container.appendChild(title);

                    const periodLine = document.createElement("div");
                    periodLine.style.marginTop = "6px";
                    periodLine.textContent = `${MONTH_LABELS[props.month - 1]} ${props.year}`;
                    container.appendChild(periodLine);

                    const haLabel = document.createElement("div");
                    haLabel.style.marginTop = "4px";
                    haLabel.append("Luas: ");
                    const haValue = document.createElement("strong");
                    haValue.textContent = `${formatNumber(Math.round(props.burned_area_ha * 10) / 10)} Ha`;
                    haLabel.appendChild(haValue);
                    container.appendChild(haLabel);

                    if (props.is_estimated) {
                      const note = document.createElement("div");
                      note.style.marginTop = "6px";
                      note.style.fontSize = "11px";
                      note.style.fontStyle = "italic";
                      note.textContent = "Perkiraan lokasi -- luas di bawah resolusi piksel citra satelit";
                      container.appendChild(note);
                    }

                    const center = geometryCenter(feature.geometry as { type: string; coordinates: unknown });
                    if (center) {
                      const actions = document.createElement("div");
                      actions.className = "coord-actions";

                      const copyBtn = document.createElement("button");
                      copyBtn.type = "button";
                      copyBtn.className = "coord-action-btn";
                      copyBtn.textContent = "Salin koordinat";
                      copyBtn.addEventListener("click", () => {
                        navigator.clipboard
                          .writeText(`${center.lat.toFixed(5)}, ${center.lon.toFixed(5)}`)
                          .then(() => {
                            copyBtn.textContent = "Disalin!";
                            window.setTimeout(() => {
                              copyBtn.textContent = "Salin koordinat";
                            }, 1500);
                          })
                          .catch(() => {
                            // Clipboard API tidak didukung di browser/webview ini --
                            // diamkan, tidak ada fallback yang bermakna.
                          });
                      });
                      actions.appendChild(copyBtn);

                      const mapsLink = document.createElement("a");
                      mapsLink.href = `https://www.google.com/maps?q=${center.lat},${center.lon}`;
                      mapsLink.target = "_blank";
                      mapsLink.rel = "noopener noreferrer";
                      mapsLink.className = "coord-action-btn";
                      mapsLink.textContent = "Google Maps";
                      actions.appendChild(mapsLink);

                      container.appendChild(actions);
                    }

                    layer.bindPopup(container);
                  }}
                />
              )}
              <LayerGroup ref={hotspotLayerGroupRef}>
                <KpsHotspotMarkersLayer
                  hotspots={displayedHotspots}
                  renderer={fireCanvasRenderer}
                  onSelect={setSelectedDetectionId}
                  registerMarker={registerMarker}
                />
              </LayerGroup>
            </Pane>
          </MapContainer>

          {timelineEnabled && timeline.buckets.length > 0 ? (
            <HotspotTimelineControl
              buckets={timeline.buckets}
              playheadIndex={timeline.playheadIndex}
              isPlaying={timeline.isPlaying}
              speed={timeline.speed}
              label={timeline.label}
              toggle={timeline.toggle}
              seek={timeline.seek}
              cycleSpeed={timeline.cycleSpeed}
              onClose={() => setTimelineOn(false)}
              onDownloadAnimation={() => setIsExportModalOpen(true)}
            />
          ) : null}
        </div>
      </div>

      {/* Konten di bawah ini mengalir dalam scroll satu halaman (bukan
          panel geser terpisah dengan scroll sendiri) -- lihat catatan
          "Eliminasi Nested Scroll" di HotspotMatrix.tsx. */}
      {selectedDetection && (
        <div className="kps-detail-sections">
          <section className="matrix-detail-card">
            <div className="matrix-detail-card__head">
              <span>Segmen Lokasi</span>
              <strong>{getStatusLabel(selectedDetection)}</strong>
            </div>
            <div className="matrix-detail-grid matrix-detail-grid--two">
              <div className="matrix-detail-item">
                <span>Sumber</span>
                <strong>{formatMetadataValue(selectedDetection.source)}</strong>
              </div>
              <div className="matrix-detail-item">
                <span>Satelit</span>
                <strong>{formatMetadataValue(selectedDetection.satellite)}</strong>
              </div>
              <div className="matrix-detail-item">
                <span>Tingkat Keyakinan</span>
                <strong>{formatConfidence(selectedDetection.confidence)}</strong>
              </div>
              <div className="matrix-detail-item">
                <span>Siang/Malam</span>
                <strong>{formatMetadataValue(selectedDetection.daynight)}</strong>
              </div>
              <div className="matrix-detail-item">
                <span>Terdeteksi</span>
                <strong>{formatTimestamp(selectedDetection.detectedAt)}</strong>
              </div>
              {(selectedDetection.fungsiKawasan || selectedDetection.kelompokKawasan) && (
                <div className="matrix-detail-item" style={{ gridColumn: "1 / -1" }}>
                  <span>Fungsi Kawasan Hutan</span>
                  <strong>
                    {formatMetadataValue(selectedDetection.fungsiKawasan)}
                    {selectedDetection.kelompokKawasan ? ` (${selectedDetection.kelompokKawasan})` : ""}
                    {selectedDetection.namaKawasan ? ` — ${selectedDetection.namaKawasan}` : ""}
                  </strong>
                </div>
              )}
            </div>
            <div className="matrix-code-block">
              <p className="matrix-code-block__label">Koordinat</p>
              <strong>
                {selectedDetection.latitude.toFixed(5)}, {selectedDetection.longitude.toFixed(5)}
              </strong>
            </div>
          </section>

          <WeatherConditionCard lat={selectedDetection.latitude} lon={selectedDetection.longitude} />

          <section className="matrix-detail-card">
            <div className="matrix-detail-card__head">
              <span>Grafik Data Intensitas</span>
              <strong>Terpilih vs populasi</strong>
            </div>
            <div className="matrix-comparison-block">
              <div className="matrix-comparison-head">
                <span>Perbandingan FRP (MW)</span>
                <strong>{formatNumber(selectedDetection.frp)}</strong>
              </div>
              <div className="matrix-comparison-list">
                {comparison.frp.map((item) => {
                  const max = Math.max(...comparison.frp.map((entry) => entry.value), 1);
                  const width = `${Math.max((item.value / max) * 100, item.value > 0 ? 12 : 0)}%`;
                  return (
                    <div key={item.label} className="matrix-comparison-row">
                      <span>{item.label}</span>
                      <div className="matrix-bar-track matrix-bar-track--mini">
                        <span className="matrix-bar-fill" style={{ width, background: item.color }} />
                      </div>
                      <strong>{item.value}</strong>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="matrix-comparison-block">
              <div className="matrix-comparison-head">
                <span>Perbandingan Kecerahan (K)</span>
                <strong>{formatNumber(selectedDetection.brightness)}</strong>
              </div>
              <div className="matrix-comparison-list">
                {comparison.brightness.map((item) => {
                  const max = Math.max(...comparison.brightness.map((entry) => entry.value), 1);
                  const width = `${Math.max((item.value / max) * 100, item.value > 0 ? 12 : 0)}%`;
                  return (
                    <div key={item.label} className="matrix-comparison-row">
                      <span>{item.label}</span>
                      <div className="matrix-bar-track matrix-bar-track--mini">
                        <span className="matrix-bar-fill" style={{ width, background: item.color }} />
                      </div>
                      <strong>{item.value}</strong>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          <section className="matrix-detail-card">
            <div className="matrix-detail-card__head">
              <span>
                Daftar Deteksi Hotspot ({displayedHotspots.length}
                {confidenceFilter ? ` / ${activeHotspots.length}` : ""} titik)
              </span>
              <strong>Ketuk untuk detail</strong>
            </div>
            <div className="detect-list">
              <table className="detect-table">
                <thead>
                  <tr>
                    <th scope="col">Tanggal</th>
                    <th scope="col">Satelit</th>
                    <th scope="col">Kelas FRP</th>
                    <th scope="col">Keyakinan</th>
                    <th scope="col">FRP</th>
                    <th scope="col">Lat/Lon</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedKpsHotspots.map((hotspot) => {
                    const isActive = selectedDetection.id === hotspot.id;
                    const confCat = getConfidenceCategory(hotspot);
                    return (
                      <tr
                        key={hotspot.id}
                        className={isActive ? "detect-row detect-row--active" : "detect-row"}
                        onClick={() => setSelectedDetectionId(hotspot.id)}
                        role="button"
                        tabIndex={0}
                        aria-current={isActive || undefined}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            setSelectedDetectionId(hotspot.id);
                          }
                        }}
                      >
                        <td className="dt-waktu">{formatTimestamp(hotspot.detectedAt)}</td>
                        <td className="dt-satelit">
                          {hotspot.source}
                          {hotspot.is_inside === false && (
                            <span
                              className="threat-outside-badge"
                              title={`Jarak ${hotspot.distance_km ?? "?"} km arah ${hotspot.bearing_compass ?? ""}`}
                            >
                              Luar ({hotspot.distance_km ?? "?"} km)
                            </span>
                          )}
                        </td>
                        <td className="dt-kelas">
                          <span
                            className={`confidence-pill confidence-pill--${
                              getFrpCategory(hotspot) === "Tinggi" ? "high" : getFrpCategory(hotspot) === "Sedang" ? "nominal" : "low"
                            }`}
                          >
                            {normalizeFrpCategoryLabel(hotspot)}
                          </span>
                        </td>
                        <td className="dt-conf">
                          <span
                            className={`confidence-pill confidence-pill--${
                              confCat === "Tinggi" ? "high" : confCat === "Sedang" ? "nominal" : "low"
                            }`}
                            title={`NASA Confidence: ${hotspot.confidence ?? "-"}`}
                          >
                            {formatConfidence(hotspot.confidence)}
                          </span>
                        </td>
                        <td className="dt-frp">{formatNumber(hotspot.frp)} MW</td>
                        <td className="dt-koord" title={`${hotspot.latitude.toFixed(4)}, ${hotspot.longitude.toFixed(4)}`}>
                          {hotspot.latitude.toFixed(3)}, {hotspot.longitude.toFixed(3)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="matrix-footer">
              <span className="matrix-footer__count">
                {displayedHotspots.length} titik{confidenceFilter ? ` (filter: ${confidenceFilter})` : ""}
              </span>
              <div className="matrix-pagination">
                <button
                  type="button"
                  className="matrix-page-btn"
                  onClick={() => setDetectionPage((page) => Math.max(1, page - 1))}
                  disabled={detectionPage === 1}
                  aria-label="Halaman sebelumnya"
                >
                  ‹
                </button>
                <span className="matrix-page-info">
                  Halaman {detectionPage} / {detectionTotalPages}
                </span>
                <button
                  type="button"
                  className="matrix-page-btn"
                  onClick={() => setDetectionPage((page) => Math.min(detectionTotalPages, page + 1))}
                  disabled={detectionPage >= detectionTotalPages}
                  aria-label="Halaman berikutnya"
                >
                  ›
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      <ExportAnimationModal
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        totalFrames={timeline.buckets.length}
        activeHotspotCount={displayedHotspots.length}
        kpsName={detail?.lembaga || agency}
        dateRangeLabel={
          isCustomRangeActive && customStartDate && customEndDate
            ? `${customStartDate} s/d ${customEndDate} (WIB)`
            : timeline.buckets.length > 0
              ? `${bucketLabelWIB(timeline.buckets[0].start, timeline.bucketMs)} – ${bucketLabelWIB(
                  timeline.buckets[timeline.buckets.length - 1].end,
                  timeline.bucketMs
                )}`
              : "Rentang Waktu Dashboard"
        }
        onStartExport={handleStartExport}
      />
    </div>
  );
}
