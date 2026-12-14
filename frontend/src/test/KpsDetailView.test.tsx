import "@testing-library/jest-dom/vitest";
import { forwardRef } from "react";
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// KpsDetailView me-render peta Leaflet (CircleMarker canvas-based) yang tidak
// bisa jalan di jsdom (Canvas.getContext tidak diimplementasikan) -- dimock
// persis pola yang sudah dipakai HotspotMap.test.tsx, bukan dites di sini
// (peta sudah ditest lewat HotspotMap.test.tsx / App.test.tsx). CircleMarker
// WAJIB forwardRef (2026-09-05, timeline animasi): KpsHotspotMarkersLayer
// memasang `ref` callback per marker untuk registry opacity playback --
// tanpa forwardRef, React memperingatkan "Function components cannot be
// given refs" tiap render.
vi.mock("react-leaflet", () => ({
  CircleMarker: forwardRef(({ children }: { children?: ReactNode }, _ref) => <div>{children}</div>),
  GeoJSON: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  LayerGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  MapContainer: ({ children }: { children?: ReactNode }) => <div data-testid="leaflet-map">{children}</div>,
  Pane: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Popup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TileLayer: () => <div data-testid="tile-layer" />,
  ZoomControl: () => <div data-testid="zoom-control" />,
  useMap: () => ({ fitBounds: vi.fn(), invalidateSize: vi.fn(), getContainer: () => document.createElement("div") })
}));

import { KpsDetailView } from "../components/KpsDetailView";
import type { DashboardHotspot } from "../hooks/useDashboardData";

// KpsDetailView fetch beberapa endpoint saat mount (detail polygon, riwayat
// KLHK) lepas dari filter waktu kustom yang ditest di sini -- semuanya perlu
// dimock supaya tidak coba jaringan sungguhan di jsdom.
const fetchMock = vi.fn<typeof fetch>();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

const polygonDetail = {
  id: 292425,
  layer_key: "psagustus2026",
  feature_key: "292425",
  lembaga: "LD LINGAT",
  nama_prov: "Riau",
  nama_kab: null,
  nama_kec: null,
  nama_desa: null,
  skema: null,
  no_sk: null,
  tgl_sk: null,
  status: null,
  wilker_bps: null,
  ps_id: null,
  luas_final: null,
  jml_kk: null,
  gambut: null,
  kph: null,
  geometry: { type: "Polygon", coordinates: [] }
};

beforeEach(() => {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith("/api/polygons/")) {
      return jsonResponse(polygonDetail);
    }
    if (url.startsWith("/api/burned-area/summary")) {
      return jsonResponse({ rows: [], unique_ha: null });
    }
    if (url.startsWith("/api/burned-area/geometry")) {
      return jsonResponse({ type: "FeatureCollection", features: [] });
    }
    if (url.startsWith("/api/burned-area/s2-summary")) {
      return jsonResponse({ rows: [] });
    }
    if (url.startsWith("/api/land-cover/status")) {
      return jsonResponse({ state: "idle", step: null, error: null, computed_at: null });
    }
    if (url.startsWith("/api/hotspots")) {
      return jsonResponse({
        count: 1,
        hotspots: [
          {
            id: "custom-1",
            source: "NASA FIRMS",
            satellite: "MODIS",
            latitude: -1.1,
            longitude: 113.1,
            brightness: 330,
            frp: 15,
            confidence: "high",
            daynight: "D",
            detected_at: "2026-04-10T02:00:00Z",
            layer_name: "LD LINGAT",
            agency_name: "LD LINGAT",
            province_name: "Riau",
            polygon_metadata: { LEMBAGA: "LD LINGAT", polygon_metadata_id: "292425" }
          }
        ],
        stats: { total: 1, by_source: {}, by_layer: {} }
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function buildHotspot(overrides: Partial<DashboardHotspot> = {}): DashboardHotspot {
  return {
    id: "dashboard-1",
    latitude: -1.234,
    longitude: 113.456,
    source: "NASA FIRMS",
    satellite: "MODIS",
    layerName: "LD LINGAT",
    agencyName: "LD LINGAT",
    provinceName: "Riau",
    brightness: 321.45,
    frp: 12.4,
    confidence: "high",
    daynight: "D",
    detectedAt: "2026-05-28T00:10:59Z",
    polygonMetadata: { LEMBAGA: "LD LINGAT", polygon_metadata_id: "292425" },
    fungsiKawasan: "",
    namaKawasan: "",
    kelompokKawasan: "",
    ...overrides
  };
}

describe("KpsDetailView", () => {
  it("defaults to the dashboard's hotspots with no custom filter applied", async () => {
    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[buildHotspot()]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );

    expect(screen.getByText("Mengikuti rentang waktu dashboard saat ini.")).toBeInTheDocument();
    expect(screen.getByText("1 titik")).toBeInTheDocument();
    // Fetch kustom belum boleh terpanggil selama kedua tanggal belum diisi.
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith("/api/hotspots"))).toBe(false);
  });

  it("switches to a custom-fetched hotspot set once both dates are filled, and resets on demand", async () => {
    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[buildHotspot(), buildHotspot({ id: "dashboard-2" })]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );

    // Total awal (mode default) datang dari 2 hotspot yang dilewatkan via prop.
    expect(await screen.findByText("2 titik")).toBeInTheDocument();

    const dateInputs = document.querySelectorAll('input[type="date"]');
    expect(dateInputs.length).toBe(2);

    fireEvent.change(dateInputs[0], { target: { value: "2026-04-01" } });
    fireEvent.change(dateInputs[1], { target: { value: "2026-04-30" } });

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith("/api/hotspots"))).toBe(true)
    );

    // Fetch custom mengembalikan cuma 1 hotspot ("custom-1") -- daftar & total
    // harus mengikuti hasil itu, bukan lagi 2 dari prop `hotspots` semula.
    await waitFor(() => expect(screen.getByText("1 titik")).toBeInTheDocument());
    expect(
      screen.getByText(
        "Rentang kustom ini hanya menyaring titik hotspot. Luas & poligon bekas terbakar (Sentinel-2 & Kementerian Kehutanan) tetap tampil penuh."
      )
    ).toBeInTheDocument();

    const resetButton = screen.getByText("Kembali ke rentang dashboard");
    fireEvent.click(resetButton);

    await waitFor(() => expect(screen.getByText("2 titik")).toBeInTheDocument());
    expect(screen.getByText("Mengikuti rentang waktu dashboard saat ini.")).toBeInTheDocument();
  });

  it("clicking a time preset (7 Hari) fills Dari/Ke with the matching date range and fetches", async () => {
    vi.setSystemTime(new Date("2026-08-25T12:00:00+07:00"));

    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[buildHotspot()]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );

    await screen.findByText("1 titik");
    fireEvent.click(screen.getByText("7 Hari"));

    const dateInputs = document.querySelectorAll<HTMLInputElement>('input[type="date"]');
    // "Hari ini" WIB tetap 2026-08-25 walau system time diset ke 12:00 WIB --
    // 7 Hari = 6 hari ke belakang + hari ini.
    expect(dateInputs[0].value).toBe("2026-08-19");
    expect(dateInputs[1].value).toBe("2026-08-25");

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith("/api/hotspots"))).toBe(true)
    );
    const hotspotCall = fetchMock.mock.calls.find(([input]) => String(input).startsWith("/api/hotspots"));
    const calledUrl = String(hotspotCall?.[0]);
    // "2026-08-19" 00:00 WIB (UTC+7) = "2026-08-18T17:00:00.000Z"; "2026-08-25"
    // 23:59:59 WIB = "2026-08-25T16:59:59.000Z".
    expect(calledUrl).toContain(encodeURIComponent("2026-08-18T17:00:00.000Z"));
    expect(calledUrl).toContain(encodeURIComponent("2026-08-25T16:59:59.000Z"));

    vi.useRealTimers();
  });

  it("shows a Timeline toggle on the map that opens the playback bar (2026-09-05)", async () => {
    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[buildHotspot(), buildHotspot({ id: "dashboard-2", detectedAt: "2026-05-29T00:10:59Z" })]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );

    await screen.findByText("2 titik");
    const toggle = await screen.findByRole("button", { name: /timeline/i });
    expect(toggle).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /pemutar waktu hotspot/i })).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(await screen.findByRole("group", { name: /pemutar waktu hotspot/i })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: /posisi waktu/i })).toBeInTheDocument();
  });

  it("shows the land-cover summary link and hands off polygon id on click", async () => {
    const onOpenTutupanLahan = vi.fn();
    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[buildHotspot()]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
        onOpenTutupanLahan={onOpenTutupanLahan}
      />
    );

    const link = await screen.findByText("Belum dianalisis →");
    fireEvent.click(link.closest("button") as HTMLButtonElement);
    expect(onOpenTutupanLahan).toHaveBeenCalledWith(292425);
  });

  it("shows the peat (gambut) info card only when the polygon overlaps a KHG", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/polygons/")) {
        return jsonResponse({
          ...polygonDetail,
          luas_final: "1430.0",
          gambut: {
            total_ha: 1429.47,
            by_fungsi: { Lindung: 1429.47 },
            khg: [
              {
                kode_khg: "KHG.61.06.02",
                nama_khg: "KHG Sungai Embalon - Sungai Palin",
                fungsi: "Lindung",
                kubah_gmbt: "Non Kubah Gambut",
                luas_ha: 1429.47
              }
            ],
            geometry: null
          }
        });
      }
      if (url.startsWith("/api/burned-area/summary")) return jsonResponse({ rows: [], unique_ha: null });
      if (url.startsWith("/api/burned-area/geometry")) return jsonResponse({ type: "FeatureCollection", features: [] });
      if (url.startsWith("/api/burned-area/s2-summary")) return jsonResponse({ rows: [] });
      if (url.startsWith("/api/land-cover/status")) {
        return jsonResponse({ state: "idle", step: null, error: null, computed_at: null });
      }
      if (url.startsWith("/api/hotspots")) return jsonResponse({ count: 0, hotspots: [], stats: { total: 0, by_source: {}, by_layer: {} } });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[buildHotspot()]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );

    expect(await screen.findByText("Kawasan gambut (FEG):")).toBeInTheDocument();
    // 1429.47 dari 1430 ha -> dibulatkan 100%.
    expect(screen.getByText(/1429\.50 Ha \(100%\)/)).toBeInTheDocument();
    expect(screen.getByText(/Lindung 1429\.50 Ha/)).toBeInTheDocument();
    // geometry: null -> kartu bilang bentuknya tidak tersedia, bukan diam-diam tampil kosong.
    expect(screen.getByText(/Bentuk kawasan tidak tersedia untuk ditampilkan di peta\./)).toBeInTheDocument();
  });

  it("shows the KPH card with each unit, falling back to the unit name when the KPH name is empty", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/polygons/")) {
        return jsonResponse({
          ...polygonDetail,
          kph: [
            {
              jenis_kph: "KPHP",
              nama_kph: "KPH Wilayah XIII Dolok Sanggul",
              unit_kph: "KPH UNIT XVII SUMATERA UTARA",
              luas_ha: 3792.94,
              persen: 85.2
            },
            {
              jenis_kph: "KPHL",
              nama_kph: null,
              unit_kph: "KPH UNIT I PAPUA BARAT DAYA",
              luas_ha: 182.1,
              persen: 4.1
            }
          ]
        });
      }
      if (url.startsWith("/api/burned-area/summary")) return jsonResponse({ rows: [], unique_ha: null });
      if (url.startsWith("/api/burned-area/geometry")) return jsonResponse({ type: "FeatureCollection", features: [] });
      if (url.startsWith("/api/burned-area/s2-summary")) return jsonResponse({ rows: [] });
      if (url.startsWith("/api/land-cover/status")) {
        return jsonResponse({ state: "idle", step: null, error: null, computed_at: null });
      }
      if (url.startsWith("/api/hotspots")) return jsonResponse({ count: 0, hotspots: [], stats: { total: 0, by_source: {}, by_layer: {} } });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[buildHotspot()]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );

    expect(await screen.findByText("Wilayah KPH:")).toBeInTheDocument();
    expect(screen.getByText("2 unit KPH")).toBeInTheDocument();
    expect(screen.getByText(/KPHP KPH Wilayah XIII Dolok Sanggul \(KPH UNIT XVII SUMATERA UTARA\)/)).toBeInTheDocument();
    expect(screen.getByText(/85% · 3792\.90 Ha/)).toBeInTheDocument();
    // nama_kph kosong -> pakai unit_kph saja, tanpa tanda kurung kosong.
    expect(screen.getByText(/^KPHL KPH UNIT I PAPUA BARAT DAYA$/)).toBeInTheDocument();
    expect(screen.getByText(/Sumber: IGT KPHP\/KPHL Kementerian Kehutanan, data per Juli 2024\./)).toBeInTheDocument();
  });

  it("hides the KPH card when the polygon is outside every KPH", async () => {
    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[buildHotspot()]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );

    expect(await screen.findByText("Info KPS")).toBeInTheDocument();
    await screen.findByText("LD LINGAT", { selector: "dd" });
    expect(screen.queryByText("Wilayah KPH:")).not.toBeInTheDocument();
  });

  it("tells the user the peat shape is shown on the map when geometry is present", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/polygons/")) {
        return jsonResponse({
          ...polygonDetail,
          luas_final: "1430.0",
          gambut: {
            total_ha: 1429.47,
            by_fungsi: { Lindung: 1000.0, Budidaya: 429.47 },
            khg: [],
            geometry: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  properties: { kode_khg: "KHG.61.06.02", nama_khg: "KHG A", fungsi: "Lindung", kubah_gmbt: "Non Kubah Gambut" },
                  geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }
                }
              ]
            }
          }
        });
      }
      if (url.startsWith("/api/burned-area/summary")) return jsonResponse({ rows: [], unique_ha: null });
      if (url.startsWith("/api/burned-area/geometry")) return jsonResponse({ type: "FeatureCollection", features: [] });
      if (url.startsWith("/api/burned-area/s2-summary")) return jsonResponse({ rows: [] });
      if (url.startsWith("/api/land-cover/status")) {
        return jsonResponse({ state: "idle", step: null, error: null, computed_at: null });
      }
      if (url.startsWith("/api/hotspots")) return jsonResponse({ count: 0, hotspots: [], stats: { total: 0, by_source: {}, by_layer: {} } });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[buildHotspot()]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );

    expect(await screen.findByText("Kawasan gambut (FEG):")).toBeInTheDocument();
    expect(screen.getByText(/Bentuk kawasan ditampilkan di peta/)).toBeInTheDocument();
    expect(screen.getByText(/Lindung 1000\.00 Ha/)).toBeInTheDocument();
  });

  it("loads polygon detail by agency when hotspots array is empty (0 hotspot)", async () => {
    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );

    await waitFor(() => {
      const byAgencyCall = fetchMock.mock.calls.find(([input]) =>
        String(input).startsWith("/api/polygons/by-agency?agency=LD%20LINGAT")
      );
      expect(byAgencyCall).toBeTruthy();
    });

    expect(await screen.findByText("Riau")).toBeInTheDocument();
    expect(screen.getByText("Total hotspot terpantau:")).toBeInTheDocument();
  });

  it("uses initialPolygonId when provided even if hotspots are empty", async () => {
    render(
      <KpsDetailView
        agency="LD LINGAT"
        initialPolygonId={292425}
        hotspots={[]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );

    await waitFor(() => {
      const directIdCall = fetchMock.mock.calls.find(([input]) =>
        String(input).startsWith("/api/polygons/292425")
      );
      expect(directIdCall).toBeTruthy();
    });

    expect(await screen.findByText("Riau")).toBeInTheDocument();
  });

  it("offers the smoke layers on the KPS detail map, all OFF by default", async () => {
    render(
      <KpsDetailView
        agency="LD LINGAT"
        hotspots={[buildHotspot()]}
        onClose={() => undefined}
        onExportPdf={() => undefined}
        isExportingPdf={false}
      />
    );
    await screen.findByText("1 titik");
    const head = await screen.findByRole("button", { name: /lapisan asap/i });
    expect(head).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(head);
    expect(screen.getByRole("button", { name: /citra satelit asap/i })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: /prakiraan pm2\.5/i })).toHaveAttribute("aria-pressed", "false");
  });
});
