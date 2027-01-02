"""The city starts a new Calls for Service dataset every January."""
import os
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from unittest.mock import patch

os.environ.setdefault('LOUISIANA911_DB_PATH', os.path.join(tempfile.gettempdir(), f'nola-year-tests-{os.getpid()}.db'))
import app
from sources import neworleans

OLD, NEW = 'aaaa-2026', 'bbbb-2027'


def entry(name, dataset_id, provenance='official'):
    return {'resource': {'name': name, 'id': dataset_id, 'provenance': provenance}}


def call(item, when):
    return {'nopd_item': item, 'typetext': 'SIMPLE BURGLARY', 'timecreate': when, 'selfinitiated': 'N',
            'block_address': '010XX Example St', 'location': {'type': 'Point', 'coordinates': [-90.07, 29.95]}}


class FakePortal:
    """Answers like Data.NOLA: a catalog, and one table of calls per dataset."""

    def __init__(self, catalog, tables):
        self.catalog, self.tables, self.requests = catalog, tables, []

    def get(self, url, *, params, timeout):
        del timeout
        if url == neworleans.CATALOG_URL:
            self.requests.append('catalog')
            return FakeResponse({'results': self.catalog})
        dataset = url.rsplit('/', 1)[1].removesuffix('.json')
        self.requests.append(dataset)
        rows = sorted(self.tables[dataset], key=lambda row: row['timecreate'], reverse=True)
        if params['$select'] == 'timecreate':
            return FakeResponse(rows[:1])
        start, end = (part.split("'")[1] for part in params['$where'].split(' AND ')[:2])
        return FakeResponse([row for row in rows if start <= row['timecreate'] < end])


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def raise_for_status(self):
        if isinstance(self.payload['results'] if isinstance(self.payload, dict) else None, Exception):
            raise self.payload['results']

    def json(self):
        return self.payload


class YearlyDatasetTests(unittest.TestCase):
    CATALOG = [entry('Calls for Service 2026', 'aaaa-2026'), entry('Calls for Service 2025', 'cccc-2025')]
    DECEMBER = [call('L0000126', '2026-12-30T10:00:00'), call('L0000226', '2026-12-31T23:59:26.677')]

    def setUp(self):
        for patcher in (patch.dict(neworleans._dataset_ids, clear=True), patch.object(neworleans, 'PINNED_DATASET_ID', '')):
            patcher.start()
            self.addCleanup(patcher.stop)

    def scrape(self, portal, now):
        with patch.object(neworleans, '_session', return_value=portal):
            return neworleans.scrape(user_agent='test', now=datetime.fromisoformat(now))

    def ids(self, calls):
        return [item['source_id'] for item in calls]

    def test_last_years_calls_stay_until_the_new_dataset_is_public(self):
        portal = FakePortal(self.CATALOG, {OLD: self.DECEMBER})
        calls, label = self.scrape(portal, '2027-01-01T19:00:00-06:00')
        self.assertEqual(self.ids(calls), ['L0000226', 'L0000126'])
        self.assertEqual(label, 'Daily log through Dec 31, 2026')

        # Published the next day: picked up by the same running collector.
        portal.catalog = [*self.CATALOG, entry('Calls for Service 2027', NEW)]
        portal.tables[NEW] = [call('A0000127', '2027-01-01T00:04:00')]
        calls, label = self.scrape(portal, '2027-01-02T12:00:00-06:00')
        self.assertEqual(label, 'Daily log through Jan 1, 2027')
        # New Year's Eve still comes from the old dataset, no longer as the newest day.
        self.assertEqual([(c['source_id'], c['is_active']) for c in calls], [('A0000127', True), ('L0000226', False)])

        portal.requests.clear()
        self.scrape(portal, '2027-01-02T12:15:00-06:00')
        self.assertNotIn('catalog', portal.requests)

    def test_a_new_dataset_that_is_still_empty_does_not_clear_december(self):
        portal = FakePortal([*self.CATALOG, entry('Calls for Service 2027', NEW)], {OLD: self.DECEMBER, NEW: []})
        calls, label = self.scrape(portal, '2027-01-02T12:00:00-06:00')
        self.assertEqual(len(calls), 2)
        self.assertEqual(label, 'Daily log through Dec 31, 2026')

    def test_the_year_changes_at_midnight_in_louisiana(self):
        portal = FakePortal(self.CATALOG, {OLD: self.DECEMBER})
        self.scrape(portal, '2027-01-01T03:00:00+00:00')  # 9 PM on December 31.
        self.assertEqual(portal.requests.count('catalog'), 1)
        self.scrape(portal, '2027-01-01T03:15:00+00:00')
        self.assertEqual(portal.requests.count('catalog'), 1)

    def test_a_failed_lookup_is_an_error_and_not_last_years_calls(self):
        for catalog in (OSError('503'), []):
            with self.subTest(catalog=catalog), self.assertRaises((OSError, ValueError)):
                self.scrape(FakePortal(catalog, {OLD: self.DECEMBER}), '2027-06-01T12:00:00-05:00')

    def test_only_the_citys_own_yearly_datasets_count(self):
        portal = FakePortal([
            entry('Call for Service 2020', 'dddd-2020'),
            entry('Calls for Service 2027', 'eeee-2027', provenance='community'),
            entry('Calls for Service 2027 by district', 'ffff-2027'),
            entry('Calls for Service 2027', '../../elsewhere'),
        ], {})
        self.assertEqual(neworleans._find_dataset_ids(portal, timeout_seconds=1), {2020: 'dddd-2020'})

    def test_a_pinned_dataset_skips_the_lookup(self):
        portal = FakePortal([], {OLD: self.DECEMBER})
        with patch.object(neworleans, 'PINNED_DATASET_ID', OLD):
            calls, _ = self.scrape(portal, '2027-01-01T19:00:00-06:00')
        self.assertEqual(len(calls), 2)
        self.assertNotIn('catalog', portal.requests)


class SkippedDayTests(unittest.TestCase):
    NEWEST = date(2026, 12, 31)

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        for patcher in (
            patch.object(app, 'DB_PATH', os.path.join(directory.name, 'live.db')),
            patch.object(app, '_neworleans_gaps_checked_through', None),
            patch.object(app, 'log'),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        app.init_db()

    def incident(self, day, *, active=False):
        row = call(f'{day:%m%d}', f'{day.isoformat()}T12:00:00')
        return neworleans._normalize_row(row, is_recent=active)

    def store(self, *days):
        app.process_incidents([self.incident(day) for day in days], source='neworleans', deactivate_missing=False)

    def stored_days(self):
        conn = app.db_connect()
        try:
            return {app._central_date_key(row[0]) for row in conn.execute('SELECT first_seen FROM incidents')}
        finally:
            conn.close()

    def every_day_except(self, *skipped, start=date(2026, 11, 5)):
        days = [start + timedelta(days=n) for n in range((self.NEWEST - start).days + 1)]
        return [day for day in days if day not in skipped]

    def test_skipped_days_are_found_across_the_archive_and_only_after_the_first_call(self):
        november, december = date(2026, 11, 13), date(2026, 12, 19)
        self.store(*self.every_day_except(november, december))
        self.assertEqual(app._neworleans_missing_days(self.NEWEST), [november, december])
        # The same days are missing once older calls move to the monthly archives.
        with patch.object(app, 'ARCHIVE_AFTER_DAYS', 0):
            self.assertGreater(app.archive_old_incidents()['archived'], 0)
        self.assertEqual(app._neworleans_missing_days(self.NEWEST), [november, december])

    def test_a_new_database_does_not_import_history(self):
        self.assertEqual(app._neworleans_missing_days(self.NEWEST), [])
        self.store(date(2026, 12, 30), self.NEWEST)
        self.assertEqual(app._neworleans_missing_days(self.NEWEST), [])

    def test_collecting_fills_skipped_days_once_and_keeps_the_newest_calls_open(self):
        skipped, unpublished = date(2026, 12, 19), date(2026, 12, 18)
        self.store(*self.every_day_except(skipped, unpublished, start=date(2026, 12, 10)))
        newest = [self.incident(self.NEWEST, active=True)]
        with patch.object(neworleans, 'scrape_days', return_value=[self.incident(skipped)]) as scrape_days:
            for _ in range(2):
                app._collect_source('neworleans', lambda: (newest, 'Daily log through Dec 31, 2026'))
        self.assertEqual([c.args[0] for c in scrape_days.call_args_list], [[unpublished, skipped]])
        self.assertIn(skipped.isoformat(), self.stored_days())
        conn = app.db_connect()
        try:
            active = conn.execute('SELECT first_seen FROM incidents WHERE is_active = 1').fetchall()
        finally:
            conn.close()
        self.assertEqual([app._central_date_key(row[0]) for row in active], ['2026-12-31'])

    def test_a_failed_fill_keeps_the_feed_healthy_and_is_tried_again(self):
        skipped = date(2026, 12, 19)
        self.store(*self.every_day_except(skipped, start=date(2026, 12, 10)))
        newest = [self.incident(self.NEWEST, active=True)]
        with patch.object(neworleans, 'scrape_days', side_effect=[OSError('503'), [self.incident(skipped)]]), \
             patch.object(app, '_record_source_health') as health:
            for _ in range(2):
                app._collect_source('neworleans', lambda: (newest, None))
        self.assertEqual([c.args for c in health.call_args_list], [('neworleans', None)] * 2)
        self.assertIn(skipped.isoformat(), self.stored_days())


if __name__ == '__main__':
    unittest.main()
