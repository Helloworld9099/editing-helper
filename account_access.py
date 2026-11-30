"""Verified Supabase identities and server-owned entitlements (staging only)."""
import os
import re
from uuid import UUID

import httpx
from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from datetime import datetime
from typing import Literal


class AccountStatus(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan: Literal["free", "pro_trial", "pro"]
    trial_available: bool
    trial_ends_at: datetime | None
    period_ends_at: datetime
    text_remaining: int = Field(ge=0, le=500)
    video_remaining: int = Field(ge=0, le=50)


class AccountAccess:
    def __init__(self):
        self.origin = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
        if not re.fullmatch(r"https://[a-z0-9]+\.supabase\.co", self.origin):
            raise ValueError("SUPABASE_URL must be the HTTPS project origin.")
        self.publishable = os.environ.get("SUPABASE_PUBLISHABLE_KEY", "").strip()
        self.secret = os.environ.get("SUPABASE_SECRET_KEY", "").strip()
        if not re.fullmatch(r"sb_publishable_[A-Za-z0-9_-]+", self.publishable):
            raise ValueError("SUPABASE_PUBLISHABLE_KEY is required.")
        if not re.fullmatch(r"sb_secret_[A-Za-z0-9_-]+", self.secret):
            raise ValueError("SUPABASE_SECRET_KEY is required.")
        enabled = os.environ.get("COACH_ACCOUNT_AI_ENABLED", "0").strip()
        if enabled not in {"0", "1"}:
            raise ValueError("COACH_ACCOUNT_AI_ENABLED must be 0 or 1.")
        self.ai_enabled = enabled == "1"

    @staticmethod
    def unauthorized():
        return HTTPException(401, "Sign in with a valid account.",
                             headers={"WWW-Authenticate": "Bearer"})

    @staticmethod
    def unavailable():
        return HTTPException(503, "Account service temporarily unavailable.")

    def require_ai(self):
        if not self.ai_enabled:
            raise HTTPException(503, "Account AI access is not enabled.")

    async def user_id(self, request: Request):
        # Keep authentication scoped to this request, including the early
        # upload guard and the route handler. Never trust client user IDs.
        cached = getattr(request.state, "verified_account_id", None)
        if cached is not None:
            return cached
        authorization = request.headers.get("authorization", "")
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not re.fullmatch(
            r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", token
        ) or len(token) > 8192:
            raise self.unauthorized()
        try:
            response = await request.app.state.model_client.get(
                self.origin + "/auth/v1/user",
                headers={"apikey": self.publishable, "Authorization": "Bearer " + token},
                timeout=5,
            )
            if response.status_code in (401, 403):
                raise self.unauthorized()
            response.raise_for_status()
            user = response.json()
            if not user.get("email_confirmed_at") or user.get("is_anonymous"):
                raise HTTPException(403, "Verify your email before using Editing Helper.")
            verified = str(UUID(user["id"]))
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
            raise self.unavailable() from None
        request.state.verified_account_id = verified
        return verified

    async def action(self, request: Request, action: str) -> AccountStatus:
        user_id = await self.user_id(request)
        try:
            response = await request.app.state.model_client.post(
                self.origin + "/rest/v1/rpc/editing_helper_account_action",
                headers={"apikey": self.secret},
                json={"p_user_id": user_id, "p_action": action},
                timeout=5,
            )
            response.raise_for_status()
            data = response.json()
            if not isinstance(data, dict):
                raise ValueError("Invalid account response")
            if data.get("error") == "forbidden":
                raise HTTPException(403, "Account access is unavailable.")
            if data.get("error") == "quota":
                raise HTTPException(429, "Your plan allowance is exhausted. Check your account limits.")
            return AccountStatus.model_validate(data)
        except (httpx.HTTPError, ValidationError, ValueError, TypeError):
            raise self.unavailable() from None
