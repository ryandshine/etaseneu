"""Wilayah KPH (KPHP/KPHL) per poligon KPS/Hutan Adat -- baca dari
`polygon_kph_overlay`, tabel turunan STATIS yang dimuat manual ke DB (lihat catatan
"Wilayah KPH" di CLAUDE.md). Tabel itu TIDAK dibuat lewat `_ensure_*` di sini;
mixin ini cuma membaca, satu SELECT per poligon saat Detail KPS dibuka.

Tabel menyimpan semua irisan > 0. Irisan tepi (beda skala batas KPS vs KPH,
median 0,003 ha) disaring di sini: baris tampil kalau >= 1% luas poligon ATAU
>= 1 ha.
"""

from __future__ import annotations

from typing import Any

KPH_MIN_PERSEN = 1
KPH_MIN_HA = 1


class _KphMixin:
    def read_kph_summary(self, polygon_metadata_id: int) -> list[dict[str, Any]] | None:
        """None kalau poligon tidak masuk KPHP/KPHL mana pun (mis. KPS di Jawa --
        wilayah Perhutani -- atau kawasan konservasi; data KPH tidak memuatnya).
        `nama_kph` bisa None (kolom ORGANISASI kosong di sumber, mis. Papua
        Barat Daya) -- tampilan memakai `unit_kph`."""
        with self.connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT jenis_kph, nama_kph, unit_kph, luas_ha, persen
                    FROM polygon_kph_overlay
                    WHERE polygon_metadata_id = %s
                      AND (persen >= %s OR luas_ha >= %s)
                    ORDER BY persen DESC
                    """,
                    (polygon_metadata_id, KPH_MIN_PERSEN, KPH_MIN_HA),
                )
                rows = cur.fetchall()

        if not rows:
            return None

        return [
            {
                "jenis_kph": r["jenis_kph"],
                "nama_kph": r["nama_kph"],
                "unit_kph": r["unit_kph"],
                "luas_ha": float(r["luas_ha"]),
                "persen": float(r["persen"]),
            }
            for r in rows
        ]
