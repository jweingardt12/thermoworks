"""Remote OAuth gateway for the ThermoWorks MCP server.

Runs the repo's stdio MCP server (packages/mcp, backed by the official
read-only ThermoWorks Integrations API) as Streamable HTTP behind an OIDC proxy
restricted to a single identity. Any OIDC
provider that supports S256 PKCE works (tested with Pocket ID).

If the OIDC settings are not configured the container still starts, serves
only /healthz and /readyz, and answers /mcp with 503. Local clients can then use
the stdio server directly with `docker exec -i <container> thermoworks-mcp`.
"""

from __future__ import annotations

import base64
import binascii
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import fastmcp
from fastmcp.server import create_proxy
from fastmcp.server.auth import AccessToken, AuthContext, TokenVerifier
from fastmcp.server.auth.oidc_proxy import OIDCConfiguration, OIDCProxy
from fastmcp.server.middleware import AuthMiddleware
from fastmcp.server.transforms.visibility import Visibility
from mcp.server.auth.provider import AuthorizeError
from starlette.requests import Request
from starlette.responses import JSONResponse

NODE = "/usr/local/bin/node"
MCP_ENTRY = "/app/mcp/dist/cli.js"

# Tools of thermoworks-mcp 0.3.0 (API-key mode, all read-only; API keys cannot
# change devices). Deny by default: a new upstream tool is not published until
# it is reviewed and added here.
REMOTE_TOOL_ALLOWLIST = frozenset(
    {
        "get_devices", "get_device", "get_live_cook_snapshot", "get_alarm_targets",
        "get_temperature_history", "get_eta", "get_device_health_summary",
        "get_api_status", "check_food_safety", "plan_cook",
    }
)

OIDC_VARS = (
    "TW_REMOTE_PUBLIC_URL", "TW_REMOTE_OIDC_ISSUER", "TW_REMOTE_OIDC_CLIENT_ID",
    "TW_REMOTE_OIDC_CLIENT_SECRET", "TW_REMOTE_OIDC_SUBJECT", "TW_REMOTE_JWT_SIGNING_KEY",
)


def _required(name: str, env: dict[str, str]) -> str:
    value = env.get(name, "").strip()
    if not value:
        raise ValueError(f"{name} is required")
    return value


def _https_origin(name: str, value: str) -> str:
    origin = value.strip().rstrip("/")
    p = urlsplit(origin)
    if (
        p.scheme != "https" or not p.hostname or p.username is not None
        or p.password is not None or p.path or p.query or p.fragment
    ):
        raise ValueError(f"{name} must be an HTTPS origin without credentials or a path")
    return origin


def _optional_email(value: str | None) -> str | None:
    if value is None or not value.strip():
        return None
    if "@" not in value:
        raise ValueError("TW_REMOTE_OIDC_EMAIL must be an email address")
    return value.strip()


def _signing_key(value: str) -> str:
    key = value.strip()
    try:
        if not key or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for c in key):
            raise ValueError
        decoded = base64.b64decode(key + "=" * (-len(key) % 4), altchars=b"-_", validate=True)
    except (ValueError, binascii.Error) as exc:
        raise ValueError("TW_REMOTE_JWT_SIGNING_KEY must be a base64url random key") from exc
    if len(decoded) < 32 or len(set(decoded)) < 16:
        raise ValueError("TW_REMOTE_JWT_SIGNING_KEY needs at least 32 random bytes")
    return key


@dataclass(frozen=True)
class Settings:
    public_url: str
    oidc_issuer: str
    oidc_client_id: str
    oidc_client_secret: str
    oidc_subject: str
    oidc_email: str | None
    jwt_signing_key: str
    thermoworks_api_key: str
    data_dir: str | None
    oauth_storage_dir: Path
    host: str = "0.0.0.0"
    port: int = 8791

    @classmethod
    def from_env(cls, environ: dict[str, str] | None = None) -> "Settings":
        env = dict(os.environ if environ is None else environ)
        port = int(env.get("TW_REMOTE_PORT", "8791"))
        if not 1 <= port <= 65535:
            raise ValueError("TW_REMOTE_PORT out of range")
        storage = Path(_required("TW_REMOTE_OAUTH_STORAGE_DIR", env))
        if not storage.is_absolute():
            raise ValueError("TW_REMOTE_OAUTH_STORAGE_DIR must be absolute")
        return cls(
            public_url=_https_origin("TW_REMOTE_PUBLIC_URL", _required("TW_REMOTE_PUBLIC_URL", env)),
            oidc_issuer=_https_origin("TW_REMOTE_OIDC_ISSUER", _required("TW_REMOTE_OIDC_ISSUER", env)),
            oidc_client_id=_required("TW_REMOTE_OIDC_CLIENT_ID", env),
            oidc_client_secret=_required("TW_REMOTE_OIDC_CLIENT_SECRET", env),
            oidc_subject=_required("TW_REMOTE_OIDC_SUBJECT", env),
            oidc_email=_optional_email(env.get("TW_REMOTE_OIDC_EMAIL")),
            jwt_signing_key=_signing_key(_required("TW_REMOTE_JWT_SIGNING_KEY", env)),
            thermoworks_api_key=_required("THERMOWORKS_API_KEY", env),
            data_dir=env.get("THERMOWORKS_DATA_DIR") or None,
            oauth_storage_dir=storage,
            host=env.get("TW_REMOTE_HOST", "0.0.0.0"),
            port=port,
        )


def _has_allowed_identity(claims: dict[str, Any], subject: str, email: str | None) -> bool:
    """Authorize only validated OIDC claims, never request headers or client input."""
    if not subject or claims.get("sub") != subject:
        return False
    if email is None:
        return True
    return claims.get("email") == email and claims.get("email_verified") is True


class RestrictedTokenVerifier:
    def __init__(self, verifier: TokenVerifier, *, subject: str, email: str | None) -> None:
        self.verifier = verifier
        self.required_scopes = verifier.required_scopes
        self.subject = subject
        self.email = email

    async def verify_token(self, token: str) -> AccessToken | None:
        verified = await self.verifier.verify_token(token)
        if verified is None or not _has_allowed_identity(verified.claims, self.subject, self.email):
            return None
        return verified


class RestrictedOIDCProvider(OIDCProxy):
    """OIDC proxy pinned to one issuer and one validated identity."""

    def __init__(self, *, pinned_issuer: str, subject: str, email: str | None, **kwargs: Any) -> None:
        self.pinned_issuer = pinned_issuer
        self.subject = subject
        self.email = email
        super().__init__(**kwargs)

    def get_oidc_configuration(self, config_url, strict, timeout_seconds) -> OIDCConfiguration:
        config = super().get_oidc_configuration(config_url, strict, timeout_seconds)
        if str(config.issuer).rstrip("/") != self.pinned_issuer:
            raise ValueError("OIDC discovery issuer does not match TW_REMOTE_OIDC_ISSUER")
        if "S256" not in (config.code_challenge_methods_supported or []):
            raise ValueError("OIDC provider must advertise S256 PKCE support")
        return config

    def get_token_verifier(self, **kwargs: Any) -> TokenVerifier:
        return RestrictedTokenVerifier(
            super().get_token_verifier(**kwargs), subject=self.subject, email=self.email
        )

    async def authorize(self, client, params):
        if not params.code_challenge:
            raise AuthorizeError(error="invalid_request", error_description="S256 PKCE is required")
        return await super().authorize(client, params)


def _identity_gate(subject: str, email: str | None):
    async def check(context: AuthContext) -> bool:
        return context.token is not None and _has_allowed_identity(context.token.claims, subject, email)

    return check


def _stdio_backend(api_key: str, data_dir: str | None) -> dict[str, Any]:
    # The child gets only the ThermoWorks API key (and recorder dir); no OAuth secrets.
    env = {"THERMOWORKS_API_KEY": api_key, "PATH": "/usr/local/bin:/usr/bin:/bin"}
    if data_dir:
        env["THERMOWORKS_DATA_DIR"] = data_dir
    return {"mcpServers": {"thermoworks": {"command": NODE, "args": [MCP_ENTRY], "env": env}}}


def _ready() -> bool:
    return Path(MCP_ENTRY).is_file() and os.access(NODE, os.X_OK)


def _add_health_routes(server, *, oauth: bool) -> None:
    @server.custom_route("/healthz", methods=["GET"])
    async def health(_request: Request) -> JSONResponse:
        return JSONResponse({"status": "ok", "oauth": oauth})

    @server.custom_route("/readyz", methods=["GET"])
    async def ready(_request: Request) -> JSONResponse:
        ok = _ready()
        return JSONResponse({"status": "ready" if ok else "not_ready"}, status_code=200 if ok else 503)


def build_proxy(api_key: str, data_dir: str | None = None, **kwargs: Any):
    server = create_proxy(
        _stdio_backend(api_key, data_dir),
        name="ThermoWorks",
        # The child uses MCP SDK 1.x (handshake-era protocol); mirroring a modern
        # client's era upstream breaks tools/list.
        mode="legacy",
        **kwargs,
    )
    server.add_transform(Visibility(False, match_all=True))
    server.add_transform(Visibility(True, names=set(REMOTE_TOOL_ALLOWLIST), components={"tool"}))
    return server


def build_server(settings: Settings):
    settings.oauth_storage_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    settings.oauth_storage_dir.chmod(0o700)
    fastmcp.settings.home = settings.oauth_storage_dir
    auth = RestrictedOIDCProvider(
        pinned_issuer=settings.oidc_issuer,
        subject=settings.oidc_subject,
        email=settings.oidc_email,
        config_url=f"{settings.oidc_issuer}/.well-known/openid-configuration",
        client_id=settings.oidc_client_id,
        client_secret=settings.oidc_client_secret,
        base_url=settings.public_url,
        resource_base_url=settings.public_url,
        issuer_url=settings.public_url,
        redirect_path="/auth/callback",
        required_scopes=["openid", "email"],
        valid_scopes=["openid", "profile", "email"],
        verify_id_token=True,
        token_endpoint_auth_method="client_secret_basic",
        forward_resource=False,
        jwt_signing_key=settings.jwt_signing_key,
        require_authorization_consent=True,
    )
    server = build_proxy(
        settings.thermoworks_api_key,
        settings.data_dir,
        auth=auth,
        middleware=[AuthMiddleware(auth=_identity_gate(settings.oidc_subject, settings.oidc_email))],
        provider_error_strategy="raise",
    )
    _add_health_routes(server, oauth=True)
    return server


def _local_only_app():
    """Health endpoints only; /mcp is unavailable until OIDC is configured."""
    from starlette.applications import Starlette
    from starlette.routing import Route

    async def health(_request: Request) -> JSONResponse:
        return JSONResponse({"status": "ok", "oauth": False})

    async def ready(_request: Request) -> JSONResponse:
        ok = _ready()
        return JSONResponse({"status": "ready" if ok else "not_ready"}, status_code=200 if ok else 503)

    async def unavailable(_request: Request) -> JSONResponse:
        return JSONResponse({"error": "remote access is not configured"}, status_code=503)

    return Starlette(routes=[
        Route("/healthz", health), Route("/readyz", ready),
        Route("/mcp", unavailable, methods=["GET", "POST", "DELETE"]),
    ])


def main() -> None:
    if not all(os.environ.get(v, "").strip() for v in OIDC_VARS):
        import uvicorn

        print("thermoworks-mcp-remote: OIDC not configured; serving health endpoints only", flush=True)
        uvicorn.run(
            _local_only_app(),
            host=os.environ.get("TW_REMOTE_HOST", "0.0.0.0"),
            port=int(os.environ.get("TW_REMOTE_PORT", "8791")),
            access_log=False,
        )
        return
    settings = Settings.from_env()
    build_server(settings).run(
        transport="streamable-http",
        host=settings.host,
        port=settings.port,
        path="/mcp",
        stateless_http=True,
        # OAuth codes/state travel in query strings; never log full URLs.
        uvicorn_config={"access_log": False},
    )


if __name__ == "__main__":
    main()
