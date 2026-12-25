import unittest
from collections import Counter
from unittest.mock import patch
from uuid import UUID

from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient

from src.core import middleware as middleware_module
from src.core.config.settings import Settings
from src.core.middleware import RateLimitMiddleware, _rate_limit_policy


class RouteRateLimitContractTests(unittest.TestCase):
    class CountingRedis:
        def __init__(self):
            self.counts = Counter()

        async def eval(self, _script, _numkeys, key, _window):
            self.counts[key] += 1
            return self.counts[key]

    @staticmethod
    def limited_app():
        app = FastAPI()
        app.add_middleware(RateLimitMiddleware)
        organizations = APIRouter(prefix="/organizations")

        @organizations.get("/{org_id}/members")
        def members(org_id: UUID):
            return {"organization": str(org_id)}

        app.include_router(organizations)
        app.add_api_route(
            "/billing/organizations/{org_id}", lambda: {"ok": True}, methods=["GET"]
        )
        auth = APIRouter(prefix="/auth")
        for path in (
            "/register", "/login", "/password/reset/request", "/password/reset/confirm",
        ):
            auth.add_api_route(path, lambda: {"ok": True}, methods=["POST"])
        oauth = APIRouter(prefix="/oauth")
        oauth.add_api_route(
            "/{provider}/start", lambda: {"ok": True}, methods=["GET"]
        )
        auth.include_router(oauth)
        app.include_router(auth)
        return app

    def assert_shared_bucket(self, paths, bucket, initial_status=200, auth=False, method="GET"):
        for backend in ("memory", "redis"):
            with self.subTest(backend=backend):
                app = self.limited_app()
                redis = self.CountingRedis() if backend == "redis" else None
                configured = Settings(
                    environment="development",
                    rate_limit_enabled=True,
                    rate_limit_requests=10 if auth else 2,
                    rate_limit_window_seconds=60,
                    auth_rate_limit_requests=2,
                    auth_rate_limit_window_seconds=120,
                    redis_url=None,
                )
                with (
                    patch.object(middleware_module, "settings", configured),
                    patch.object(RateLimitMiddleware, "_redis_client", return_value=redis),
                    patch.object(middleware_module, "time", return_value=1_000),
                    TestClient(app, client=("192.0.2.1", 12345)) as client,
                ):
                    for path in paths[:2]:
                        self.assertEqual(client.request(method, path).status_code, initial_status)
                    for path in paths[2:]:
                        response = client.request(method, path)
                        self.assertEqual(response.status_code, 429)
                        self.assertEqual(response.json()["error"]["code"], "RATE_LIMITED")
                        self.assertEqual(response.headers["retry-after"], "120" if auth else "60")

                    key = f"{bucket}:192.0.2.1"
                    if redis is not None:
                        window = 120 if auth else 60
                        redis_key = f"{configured.rate_limit_prefix}:{key}:{1_000 // window}"
                        self.assertEqual(dict(redis.counts), {redis_key: len(paths)})
                    else:
                        middleware = app.middleware_stack
                        while not isinstance(middleware, RateLimitMiddleware):
                            middleware = middleware.app
                        self.assertEqual(set(middleware.requests), {key})

    def test_organization_ids_share_the_route_template_bucket(self):
        ids = [str(UUID(int=index)) for index in range(1, 6)]
        self.assert_shared_bucket(
            [f"/organizations/{org_id}/members" for org_id in ids],
            "route:GET:/organizations/{org_id}/members",
        )
        self.assert_shared_bucket(
            [f"/billing/organizations/{org_id}" for org_id in ids],
            "route:GET:/billing/organizations/{org_id}",
        )

    def test_distinct_missing_paths_share_one_fixed_bucket(self):
        self.assert_shared_bucket(
            ["/missing-a", "/missing-b", "/missing/c", "/organizations/x/unknown"],
            "route:unmatched",
            initial_status=404,
        )

    def test_oauth_providers_share_the_sensitive_auth_bucket(self):
        self.assert_shared_bucket(
            [f"/auth/oauth/{provider}/start" for provider in ("google", "github", "other", "new")],
            "auth:oauth-start",
            auth=True,
        )

    def test_included_auth_routes_use_sensitive_limits(self):
        for path, bucket in (
            ("/auth/register", "auth:register"),
            ("/auth/login", "auth:login"),
            ("/auth/password/reset/request", "auth:password-reset-request"),
            ("/auth/password/reset/confirm", "auth:password-reset-confirm"),
        ):
            with self.subTest(path=path):
                self.assert_shared_bucket([path] * 4, bucket, auth=True, method="POST")

    def test_method_mismatch_uses_a_template_and_full_match_takes_precedence(self):
        from starlette.requests import Request

        app = FastAPI()
        items = APIRouter()
        items.add_api_route("/{first}", lambda: {}, methods=["GET"])
        items.add_api_route("/{second}", lambda: {}, methods=["POST"])
        app.include_router(items, prefix="/items")
        configured = Settings(rate_limit_requests=2, rate_limit_window_seconds=60)
        with patch.object(middleware_module, "settings", configured):
            for method, template in (("POST", "second"), ("DELETE", "first")):
                with self.subTest(method=method):
                    for value in ("one", "two"):
                        request = Request({
                            "type": "http", "app": app, "method": method,
                            "path": f"/items/{value}", "root_path": "",
                            "headers": [], "query_string": b"",
                        })
                        self.assertEqual(
                            _rate_limit_policy(request),
                            (f"route:{method}:/items/{{{template}}}", 2, 60),
                        )
                        self.assertNotIn("route", request.scope)
                        self.assertNotIn("path_params", request.scope)
                        self.assertNotIn("fastapi", request.scope)
