"""Exercise account-mode authorization and provider boundaries with simulated services."""
import json
import os
import unittest
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from app import create_app
from test_demo_auth import FakeRedis
from quota_limits import VIDEO_PATH

UID = "00000000-0000-4000-8000-000000000001"
TOKEN = "test.header.signature"
AUTH = {"Authorization": "Bearer " + TOKEN}
STATE = {
    "plan": "free", "trial_available": True, "trial_ends_at": None,
    "period_ends_at": "2027-01-01T00:00:00Z", "text_remaining": 30, "video_remaining": 3,
}


class AccountModeTests(unittest.TestCase):
    settings = {
        "COACH_PROVIDER": "gemini", "GEMINI_API_KEY": "test-provider-key",
        "COACH_AUTH_MODE": "account", "COACH_REQUIRE_AUTH": "1",
        "COACH_ACCOUNT_AI_ENABLED": "1", "COACH_ACCOUNT_GLOBAL_PER_DAY": "10",
        "SUPABASE_URL": "https://testproject.supabase.co",
        "SUPABASE_PUBLISHABLE_KEY": "sb_publishable_test",
        "SUPABASE_SECRET_KEY": "sb_secret_test",
        "COACH_ALLOWED_HOSTS": "testserver",
    }

    def setUp(self):
        self.calls = []
        self.store = FakeRedis()
        self.verified = True
        self.rpc_error = None
        self.auth_error = None

    def upstream(self, req):
        self.calls.append((req.url.host, req.url.path))
        if req.url.host == "testproject.supabase.co":
            if req.url.path == "/auth/v1/user":
                self.assertEqual(req.headers["apikey"], "sb_publishable_test")
                if self.auth_error:
                    return httpx.Response(self.auth_error, text="secret internal error")
                if req.headers.get("authorization") != "Bearer " + TOKEN:
                    return httpx.Response(401)
                return httpx.Response(200, json={
                    "id": UID, "email_confirmed_at": "2026-11-29T12:00:00Z" if self.verified else None,
                    "is_anonymous": False,
                })
            self.assertEqual(req.url.path, "/rest/v1/rpc/editing_helper_account_action")
            self.assertEqual(req.headers["apikey"], "sb_secret_test")
            self.assertNotIn("authorization", req.headers)
            data = json.loads(req.content)
            self.assertEqual(data["p_user_id"], UID)
            action = data["p_action"]
            self.calls.append(("rpc", action))
            if self.rpc_error:
                return httpx.Response(200, json={"error": self.rpc_error})
            return httpx.Response(200, json=STATE)
        self.assertEqual(req.url.host, "generativelanguage.googleapis.com")
        self.assertEqual(req.headers["x-goog-api-key"], "test-provider-key")
        self.assertNotIn("authorization", req.headers)
        self.assertNotIn("apikey", req.headers)
        self.assertEqual(json.loads(req.content)["generationConfig"]["maxOutputTokens"], 2048)
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "Answer"}]}}]})

    def client(self, **settings):
        with patch.dict(os.environ, {**self.settings, **settings}, clear=True):
            api = create_app(transport=httpx.MockTransport(self.upstream), quota_store=self.store)
        return TestClient(api)

    def test_account_status_and_explicit_trial_use_verified_identity(self):
        with self.client() as c:
            self.assertEqual(c.get("/v1/account", headers=AUTH).json()["plan"], "free")
            result = c.post("/v1/account/trial", headers=AUTH,
                            json={"user_id": "someone-else", "plan": "pro", "paid": True})
            self.assertEqual(result.status_code, 200)
            self.assertIn(("rpc", "start_trial"), self.calls)
            self.assertFalse(any(host == "generativelanguage.googleapis.com" for host, _ in self.calls))

    def test_missing_forged_and_unverified_tokens_cannot_reach_rpc_or_ai(self):
        with self.client() as c:
            for headers in ({}, {"Authorization": "Bearer bad.token.value"}):
                self.assertEqual(c.get("/v1/account", headers=headers).status_code, 401)
                self.assertEqual(c.post("/v1/coach", headers=headers, json={"question": "Q"}).status_code, 401)
                with patch("app.prepare_clip", side_effect=AssertionError("Must not decode")):
                    self.assertEqual(c.post(VIDEO_PATH, headers=headers, content=b"bad").status_code, 401)
            self.verified = False
            self.assertEqual(c.post("/v1/account/trial", headers=AUTH).status_code, 403)
        self.assertFalse(any(host == "rpc" or host == "generativelanguage.googleapis.com"
                             for host, _ in self.calls))

    def test_staging_default_disables_ai_but_allows_account_management(self):
        with self.client(COACH_ACCOUNT_AI_ENABLED="0") as c:
            self.assertEqual(c.get("/v1/account", headers=AUTH).status_code, 200)
            self.assertEqual(c.post("/v1/account/trial", headers=AUTH).status_code, 200)
            self.assertEqual(c.post("/v1/coach", headers=AUTH, json={"question": "Q"}).status_code, 503)
            self.assertEqual(c.post(VIDEO_PATH, headers=AUTH, content=b"bad").status_code, 503)
        self.assertFalse(any(host == "generativelanguage.googleapis.com" for host, _ in self.calls))

    def test_quota_and_suspension_block_model_and_video_decoder(self):
        with self.client() as c:
            for error, expected in (("quota", 429), ("forbidden", 403)):
                self.rpc_error = error
                self.assertEqual(c.post("/v1/coach", headers=AUTH,
                                        json={"question": "Q"}).status_code, expected)
                with patch("app.prepare_clip", side_effect=AssertionError("Must not decode")):
                    self.assertEqual(c.post(VIDEO_PATH, headers=AUTH, content=b"bad").status_code, expected)
        self.assertFalse(any(host == "generativelanguage.googleapis.com" for host, _ in self.calls))

    def test_text_charges_account_and_global_before_provider(self):
        with self.client(COACH_ACCOUNT_GLOBAL_PER_DAY="1") as c:
            first = c.post("/v1/coach", headers=AUTH, json={"question": "Q"})
            self.assertEqual(first.status_code, 200, first.text)
            self.assertEqual(c.post("/v1/coach", headers=AUTH, json={"question": "Q"}).status_code, 429)
        model = ("generativelanguage.googleapis.com", "/v1beta/models/gemini-2.5-flash:generateContent")
        self.assertEqual(self.calls.count(model), 1)
        self.assertLess(self.calls.index(("rpc", "charge_text")), self.calls.index(model))
        self.assertEqual(self.calls.count(("rpc", "charge_text")), 1)

    def test_auth_outage_and_redis_outage_fail_closed(self):
        with self.client() as c:
            self.auth_error = 500
            r = c.get("/v1/account", headers=AUTH)
            self.assertEqual(r.status_code, 503)
            self.assertNotIn("secret internal error", r.text)
            self.store.fail = True
            self.assertEqual(c.post("/v1/coach", headers=AUTH, json={"question": "Q"}).status_code, 503)
        self.assertFalse(any(host == "generativelanguage.googleapis.com" for host, _ in self.calls))

    def test_account_mode_rejects_unsafe_configuration(self):
        for settings, expected in (
            ({"SUPABASE_SECRET_KEY": ""}, "SUPABASE_SECRET_KEY"),
            ({"SUPABASE_URL": "http://example.com"}, "SUPABASE_URL"),
            ({"COACH_ACCOUNT_GLOBAL_PER_DAY": ""}, "COACH_ACCOUNT_GLOBAL_PER_DAY"),
            ({"COACH_ACCESS_TOKEN": "old-shared-token"}, "COACH_ACCESS_TOKEN"),
        ):
            with self.subTest(settings=settings), self.assertRaisesRegex(ValueError, expected):
                self.client(**settings)


if __name__ == "__main__":
    unittest.main()
