# Development

The [project README](../README.md) covers installation. This guide covers source development and testing; see the [deployment guide](../desktop/JUDGE_DEMO.md) for hosting and installer builds.

## Architecture

Electron provides the desktop interface. FastAPI validates questions, retrieves editor-specific context from a SQLite FTS5 index, and calls the configured model provider. The hosted demo uses Gemini and Redis-backed request quotas. The application does not inspect or control editing software.

| Component | Responsibility |
| --- | --- |
| `desktop/src/`, `desktop/renderer/` | Desktop windows, settings, chat, and HTTP client |
| `app.py` | API, model providers, and request admission |
| `demo_access.py`, `quota_limits.py` | Guest quotas and request-size protection |
| `knowledge_rag.py`, `knowledge/sources/` | Search index and attributed knowledge |
| `tests/`, `desktop/test/` | Backend and desktop regression tests |
| `launch.py` | Optional local llama.cpp launcher |

See the [knowledge source policy](../knowledge/README.md) for the distinction between source-reviewed summaries and link-only references. Retrieval and automated tests do not establish real-world editing accuracy. The earlier local-model training prototype is not part of the hosted product and remains in Git history.

## Desktop development

Requires Node.js 22.12+ and npm. From the repository root:

```bash
cd desktop
npm ci
npm test
npm run mock
```

In another terminal, from `desktop/`:

```bash
EDITING_HELPER_DEV_SETTINGS=1 npm start
```

Choose an editor, right-click the mascot, open Settings, and set the server address to `http://127.0.0.1:8001`. The mock returns labeled test replies without a model or access token. Use `/long`, `/slow`, and `/err` to exercise scrolling, the three-dot reply bubble, and error handling. While waiting, Send and Clear chat should be disabled, and the interface should remain responsive. Use `npm run start:normal` to diagnose floating-window issues. Developer connection fields are hidden in ordinary and packaged guest-demo modes.

## Backend development

Requires Python 3.11+. From the repository root:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python knowledge_rag.py validate
python knowledge_rag.py build
python -m unittest discover -s tests -v
```

For local Ollama development, start Ollama separately, download the configured model, and run the API on loopback:

```bash
ollama pull qwen3.5:4b
COACH_RAG_ENABLED=1 python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

Set the developer desktop server address to `http://127.0.0.1:8000`. For a compatible local GGUF and llama.cpp executable, use:

```bash
python launch.py --runner /path/to/llama-server --model /path/to/model.gguf -- \
  "$PWD/desktop/node_modules/.bin/electron" "$PWD/desktop"
```

Hosted providers require server-side credentials and either shared-token mode or bounded guest-demo mode. See [.env.example](../.env.example). Never expose an unauthenticated local development server to the internet.

## API contract

`GET /health` reports liveness, not provider availability.

`POST /v1/coach` accepts JSON:

```json
{"question":"How do I create a smooth zoom?","editor":"DaVinci Resolve","version":"20.1"}
```

Editor and version are optional. The reply contains an `answer` string and, when available, `sources`. Questions are limited to 1,000 characters and POST bodies to 32 KiB, including streamed bodies. Private hosted deployments require a bearer token. Demo quotas reserve one model call for text; video analysis reserves two model calls and one separate video-analysis unit after validation. Independent guest upload-attempt limits and a read-only budget preflight protect media decoding. Request bodies have bounded upload time and per-process concurrency.

| Status | Meaning |
| --- | --- |
| 200 | Successful reply |
| 401 | Invalid private access token |
| 413 / 422 | Oversized or invalid input |
| 429 | Backend busy or demo quota exhausted |
| 502 | Failed or invalid upstream response |
| 503 | Model, provider, or quota service unavailable |
| 504 | Provider timeout |

## Verification

Run the backend suite above and `cd desktop && npm ci && npm test`. Optional renderer checks: install Playwright in a development virtual environment, run `python -m playwright install chromium`, then `python test/ui/ui_check.py` from `desktop/`. Renderer checks do not exercise native Electron windows.

Before distributing, manually verify:

- The welcome screen, reply indicator, chat-size presets, keyboard shortcuts, and quit menu.
- The mascot stays the same size while dragging, the chat follows without stealing focus, and both remain on screen.
- Editor and version settings persist and affect requests.
- The public build exposes no developer connection fields and sends no private credentials.
- Successful, slow, failed, and rate-limited requests display correctly; source links open only when selected.
- The installer works on clean Windows and Linux machines.

Model and Redis unit tests use simulated services. The [deployment guide](../desktop/JUDGE_DEMO.md) covers live and packaged verification.

## Account and subscription foundation (staging)

The separate `COACH_AUTH_MODE=account` service verifies Supabase access tokens
with Supabase Auth and uses an RPC executable only by the backend secret role.
The authenticated user's UUID is derived server-side. The SQL migration is
`supabase/migrations/202611290001_account_entitlements.sql`. Apply it once to
a dedicated development project, never to an unrelated production database.
Use the publishable and secret API keys in the matching backend runtime
environment variables from `.env.example`. Do not commit keys. Keep the
existing guest demo and private service unchanged.

Initial, provisional allowances: permanent Free (30 text, 3 video per UTC
calendar month); optional Pro trial (50 text, 5 video total, 168 hours, one per
verified account); Pro (500 text, 50 video per UTC calendar month in staging,
only with a server-managed unexpired paid entitlement). A trial starts only
on explicit request, needs no card, never charges, and returns to Free on
expiry. Free allowance is preserved if a trial expires in the same month.
Paid entitlements are reserved for a later verified billing integration; no
payment or public self-service activation is implemented.

Authenticated endpoints: `GET /v1/account` returns plan, remaining units and
period/trial expiry; `POST /v1/account/trial` starts the one-time trial and
returns status. Both require a verified user access token. Chat and clip
routes also require it in account mode, with account, IP, and global limits.
Use `COACH_ACCOUNT_AI_ENABLED=0` (default) to test accounts without any model
calls. For local integration tests use the mocked provider or a local model.
Do not enable hosted AI until provider eligibility, privacy and a monetary
budget are verified. The Redis cap measures calls, not exact spending.
Keep commercial staging isolated from the public demo and its provider
credentials. Account status is checked online; short access-token lifetimes
and explicit server-side suspension are important because logout does not
necessarily revoke an already issued access token immediately.

Next: desktop sign-in/session refresh and account UI; verified checkout and
webhook-based entitlement changes with billing-period allowance; durable
provider cost ledger and monetary ceiling; signup-abuse, account deletion,
privacy, code-signing, clean-machine and clip-quality release gates.

### Desktop account preview

The branch includes a nonsecret publisher configuration for the current
Northflank and Supabase staging projects. Run from the desktop directory:

```sh
npm ci
EDITING_HELPER_ACCOUNT_PREVIEW=1 npm start
```

Choose your editor if prompted, then open Settings to create an account or
sign in. For email confirmation, use the Supabase Confirm signup email
template with `{{ .Token }}` (six-digit code); enter that code and the email
in Settings and select Verify. Confirm email must be enabled. The default
Supabase email delivery is limited to project-team addresses and two emails
per hour; set up custom SMTP before public registration. Keep the AI switch
off while verifying the trial, logout, restart and allowance display. No
checkout or live subscription is enabled. Password reset and public signup
abuse protection are required before commercial distribution.

Only the refresh token is stored, encrypted through the OS keyring and bound
to the configured origins. If secure storage is unavailable, the session is
memory-only. Tokens never cross the renderer bridge. Signing out attempts
to revoke the current refresh session and clears the local saved token.

### Signup and authentication troubleshooting

For this preview set `COACH_ACCOUNT_ENABLED=1` and keep
`COACH_ACCOUNT_AI_ENABLED=0`. The first setting controls account-route
admission, while the second disables model calls only. Supabase sends
confirmation email independently of these flags.

In Supabase Auth > Providers > Email, enable Confirm email, set minimum
password length to 12, and require lowercase, uppercase, digits and symbols.
The preview validates this policy before sending a signup request. The
server setting is necessary because other clients can call Supabase directly.
The verification field only opens after the signup response reports a real
pending confirmation. Provider acceptance does not establish inbox delivery.
If the built-in mail service rejects the recipient or limits sending, use
a project team email for testing or configure custom SMTP. Review Auth logs
for the exact error code; never share access tokens, passwords or OTPs.
