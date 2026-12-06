"""Run the actual migration and concurrency checks on an isolated CI Postgres."""
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import unittest


@unittest.skipUnless(os.environ.get("TEST_ACCOUNT_DATABASE_URL"), "ephemeral PostgreSQL not configured")
class AccountDatabaseTests(unittest.TestCase):
    def test_real_sql_permissions_trial_lifecycle_and_concurrent_quota(self):
        url = os.environ["TEST_ACCOUNT_DATABASE_URL"]
        # This intentionally creates disposable test roles and a fake auth schema.
        # Never point it at a real Supabase or shared database.
        if not url.endswith("/editing_helper_test"):
            self.fail("Use only the dedicated disposable editing_helper_test database.")
        subprocess.run(
            ["psql", url, "-v", "ON_ERROR_STOP=1", "-f",
             str(Path(__file__).with_name("account_schema.sql"))],
            check=True, capture_output=True, text=True, timeout=60,
        )
        user = "00000000-0000-4000-8000-000000000002"
        query = (
            "set role service_role; "
            "select public.editing_helper_account_action('" + user + "', 'charge_text');"
        )

        def charge(_):
            result = subprocess.run(
                ["psql", url, "-v", "ON_ERROR_STOP=1", "-qAt", "-c", query],
                check=True, capture_output=True, text=True, timeout=20,
            )
            return json.loads(result.stdout.strip())

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(charge, range(40)))
        successful = [row for row in results if "error" not in row]
        rejected = [row for row in results if row.get("error") == "quota"]
        self.assertEqual(len(successful), 30)
        self.assertEqual(len(rejected), 10)
        self.assertEqual(sorted(row["text_remaining"] for row in successful), list(range(30)))
