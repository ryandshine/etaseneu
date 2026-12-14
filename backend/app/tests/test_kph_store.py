"""_KphMixin dengan koneksi PALSU -- tidak menyentuh Postgres (bahaya #1
CLAUDE.md). Yang diuji: bentuk balikan dari baris polygon_kph_overlay, None saat
poligon tidak masuk KPH mana pun, dan ambang irisan tepi dikirim ke query."""

from __future__ import annotations

from contextlib import contextmanager
from decimal import Decimal

from app.services.postgres_store._kph import KPH_MIN_HA, KPH_MIN_PERSEN, _KphMixin


class _FakeCursor:
    def __init__(self, store):
        self._store = store

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def execute(self, sql, params=None):
        self._store.executed = (sql, params)

    def fetchall(self):
        return self._store.rows


class _FakeConn:
    def __init__(self, store):
        self._store = store

    def cursor(self):
        return _FakeCursor(self._store)


class _Store(_KphMixin):
    def __init__(self, rows):
        self.rows = rows
        self.executed = None

    @contextmanager
    def connection(self):
        yield _FakeConn(self)


def test_read_kph_summary_returns_none_when_outside_kph():
    assert _Store([]).read_kph_summary(999) is None


def test_read_kph_summary_returns_units_as_floats():
    rows = [
        {
            "jenis_kph": "KPHP",
            "nama_kph": "KPH Wilayah XIII Dolok Sanggul",
            "unit_kph": "KPH UNIT XVII SUMATERA UTARA",
            "luas_ha": Decimal("3792.9"),
            "persen": Decimal("85.2"),
        },
        {
            "jenis_kph": "KPHL",
            "nama_kph": None,
            "unit_kph": "KPH UNIT I PAPUA BARAT DAYA",
            "luas_ha": Decimal("182.1"),
            "persen": Decimal("4.1"),
        },
    ]

    result = _Store(rows).read_kph_summary(42)

    assert result == [
        {
            "jenis_kph": "KPHP",
            "nama_kph": "KPH Wilayah XIII Dolok Sanggul",
            "unit_kph": "KPH UNIT XVII SUMATERA UTARA",
            "luas_ha": 3792.9,
            "persen": 85.2,
        },
        {
            "jenis_kph": "KPHL",
            "nama_kph": None,
            "unit_kph": "KPH UNIT I PAPUA BARAT DAYA",
            "luas_ha": 182.1,
            "persen": 4.1,
        },
    ]


def test_read_kph_summary_passes_sliver_threshold_to_query():
    store = _Store([])
    store.read_kph_summary(42)

    _sql, params = store.executed
    assert params == (42, KPH_MIN_PERSEN, KPH_MIN_HA)
    assert (KPH_MIN_PERSEN, KPH_MIN_HA) == (1, 1)
