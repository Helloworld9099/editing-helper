"""Write a nonsecret judge-demo connection URL for an Electron installer."""
import json
import os
import re
from pathlib import Path
from urllib.parse import urlsplit


def https_origin(name: str, env=None) -> str:
    value = (env if env is not None else os.environ).get(name, "").strip()
    try:
        parsed = urlsplit(value)
        valid = (parsed.scheme == "https" and bool(parsed.hostname)
                 and not parsed.username and not parsed.password
                 and parsed.path in ("", "/") and not parsed.query and not parsed.fragment
                 and parsed.port in (None, 443))
    except ValueError:
        valid = False
    if not valid:
        raise ValueError(f"{name} must be an HTTPS origin without credentials, paths, or query.")
    return value.rstrip("/")


def build_config(env=None):
    """Fail closed unless a valid publisher HTTPS address is provided."""
    env = env if env is not None else os.environ
    mode = env.get("PUBLIC_AUTH_MODE", "guest-demo")
    config = {"apiBaseUrl": https_origin("PUBLIC_API_URL", env), "authentication": mode}
    if mode == "guest-demo":
        return config
    if mode != "user-accounts":
        raise ValueError("PUBLIC_AUTH_MODE must be guest-demo or user-accounts.")
    project = https_origin("PUBLIC_SUPABASE_URL", env)
    key = env.get("PUBLIC_SUPABASE_PUBLISHABLE_KEY", "").strip()
    if not re.fullmatch(r"https://[a-z0-9]+\.supabase\.co", project):
        raise ValueError("PUBLIC_SUPABASE_URL must be a Supabase project HTTPS origin.")
    if not re.fullmatch(r"sb_publishable_[A-Za-z0-9_-]+", key):
        raise ValueError("PUBLIC_SUPABASE_PUBLISHABLE_KEY must be a publishable key, not a secret.")
    return {**config, "supabaseUrl": project, "supabasePublishableKey": key}


if __name__ == "__main__":
    try:
        config = build_config()
    except ValueError as error:
        raise SystemExit(str(error)) from None
    destination = Path(__file__).resolve().parents[2] / "desktop" / "src" / "release-config.json"
    destination.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    print("Generated public connection configuration without private credentials.")
