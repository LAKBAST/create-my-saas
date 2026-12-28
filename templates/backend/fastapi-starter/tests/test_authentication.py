import asyncio
import unittest
from unittest.mock import AsyncMock, patch
from datetime import timedelta
from uuid import uuid4
from types import SimpleNamespace

import jwt
from fastapi.testclient import TestClient
from sqlalchemy.sql.dml import Update

from src.core import middleware as middleware_module
from src.core.config import settings
from src.db.database import get_db
from main import app
from src.modules.auth.dependencies import get_user_repository
from src.modules.auth.security.tokens import utc_now
from src.modules.users.model import OAuthAccount, RefreshToken, User
from src.modules.auth.service import AuthService
from src.modules.users.model import TokenPurpose
from src.modules.users.schemas import UserLogin


class InMemorySession:
    """Small async-session seam used to exercise the HTTP authentication flow."""

    def __init__(self):
        self.records = []

    def add(self, record):
        self.records.append(record)

    async def commit(self):
        pass

    async def rollback(self):
        pass

    async def execute(self, _statement):
        # HTTP tests do not emulate SQL; this seam only needs to accept the
        # conditional token updates issued by the real service.
        return InMemoryResult()


class InMemoryResult:
    def scalar_one_or_none(self):
        return None


class InMemoryUserRepository:
    def __init__(self):
        self.users_by_email = {}
        self.users_by_id = {}

    async def create_user(self, user: User) -> User:
        user.id = uuid4()
        user.email_verified = False
        user.is_active = True
        self.users_by_email[user.email] = user
        self.users_by_id[str(user.id)] = user
        return user

    async def get_user_by_email(self, email: str) -> User | None:
        return self.users_by_email.get(email.lower())

    async def get_user_by_id(self, user_id) -> User | None:
        return self.users_by_id.get(str(user_id))

    async def get_user_by_id_for_update(self, user_id) -> User | None:
        return await self.get_user_by_id(user_id)

    async def save(self, user: User) -> User:
        self.users_by_email[user.email] = user
        self.users_by_id[str(user.id)] = user
        return user


class OAuthIdentitySession:
    """Exercises provider-subject linking without a database server."""
    def __init__(self):
        self.accounts: list[OAuthAccount] = []
        self.sessions: list[RefreshToken] = []
        self.pending: list[object] = []

    def add(self, record):
        self.pending.append(record)

    async def commit(self):
        self.accounts.extend(record for record in self.pending if isinstance(record, OAuthAccount))
        self.sessions.extend(record for record in self.pending if isinstance(record, RefreshToken))
        self.pending.clear()

    async def rollback(self):
        self.pending.clear()

    async def execute(self, statement):
        params = statement.compile().params
        if not isinstance(statement, Update) and "token_hash_1" in params:
            token = next((item for item in self.sessions if item.token_hash == params["token_hash_1"]), None)
            value = token if statement.column_descriptions[0]["expr"] is RefreshToken else token.user_id if token else None
            return SimpleNamespace(scalar_one_or_none=lambda: value)
        if isinstance(statement, Update) and statement.table.name == "refresh_tokens":
            user_id = params.get("user_id_1")
            digest = params.get("token_hash_1")
            claimed = None
            for token in self.sessions:
                if token.revoked_at is None and (
                    token.user_id == user_id if user_id else token.token_hash == digest
                ):
                    token.revoked_at = params["revoked_at"]
                    token.replaced_by_id = params.get("replaced_by_id")
                    claimed = token.user_id
            return SimpleNamespace(scalar_one_or_none=lambda: claimed)
        provider = next((value for key, value in params.items() if "provider" in key), None)
        subject = next((value for key, value in params.items() if "provider_account_id" in key), None)
        account = next((item for item in self.accounts if item.provider == provider and item.provider_account_id == subject), None)
        return SimpleNamespace(scalar_one_or_none=lambda: account)


class AuthenticationApiTests(unittest.TestCase):
    registration = {
        "email": "person@example.com",
        "password": "password123",
        "name": "Person Example",
    }

    def setUp(self):
        self.rate_limit_patch = patch.object(
            middleware_module,
            "settings",
            type(settings)(**{**settings.__dict__, "rate_limit_enabled": False}),
        )
        self.rate_limit_patch.start()
        self.db = InMemorySession()
        self.users = InMemoryUserRepository()

        async def override_db():
            yield self.db

        async def override_user_repository():
            return self.users

        app.dependency_overrides[get_db] = override_db
        app.dependency_overrides[get_user_repository] = override_user_repository
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.rate_limit_patch.stop()
        app.dependency_overrides.clear()

    def register(self, **overrides):
        return self.client.post("/auth/register", json=self.registration | overrides)

    def login(self, **overrides):
        credentials = {
            "email": self.registration["email"],
            "password": self.registration["password"],
        } | overrides
        return self.client.post("/auth/login", json=credentials)

    def test_register_creates_a_public_user_and_rejects_duplicates(self):
        response = self.register()

        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()["email"], self.registration["email"])
        self.assertEqual(response.json()["name"], self.registration["name"])
        self.assertFalse(response.json()["email_verified"])
        self.assertTrue(response.json()["is_active"])
        self.assertNotIn("password_hash", response.json())

        duplicate = self.register()
        self.assertEqual(duplicate.status_code, 409)
        self.assertEqual(duplicate.json()["error"]["code"], "EMAIL_ALREADY_EXISTS")

    def test_login_returns_tokens_and_rejects_invalid_credentials(self):
        self.register()

        response = self.login()
        self.assertEqual(response.status_code, 200)
        self.assertIsInstance(response.json()["accessToken"], str)
        self.assertEqual(response.json()["user"]["email"], self.registration["email"])
        self.assertIsInstance(response.json()["access_token"], str)
        self.assertNotIn("refresh_token", response.json())
        self.assertIn(f"{settings.refresh_cookie_name}=", response.headers["set-cookie"])
        self.assertIn("HttpOnly", response.headers["set-cookie"])
        cookies = response.headers.get_list("set-cookie")
        refresh_cookie = next(cookie for cookie in cookies if cookie.startswith(f"{settings.refresh_cookie_name}="))
        csrf_cookie = next(cookie for cookie in cookies if cookie.startswith(f"{settings.csrf_cookie_name}="))
        self.assertIn("; Path=/auth;", refresh_cookie)
        self.assertIn("HttpOnly", refresh_cookie)
        self.assertIn("SameSite=lax", refresh_cookie)
        self.assertIn("; Path=/;", csrf_cookie)
        self.assertNotIn("HttpOnly", csrf_cookie)
        self.assertEqual(response.json()["token_type"], "bearer")

        invalid = self.login(password="not-the-password")
        self.assertEqual(invalid.status_code, 401)
        self.assertEqual(invalid.json()["error"]["code"], "INVALID_CREDENTIALS")

    def test_refresh_and_logout_require_the_double_submit_csrf_value(self):
        self.register()
        self.login()

        refresh = self.client.post("/auth/refresh")
        logout = self.client.post("/auth/logout")

        self.assertEqual((refresh.status_code, refresh.json()["error"]["code"]), (403, "INVALID_CSRF_TOKEN"))
        self.assertEqual((logout.status_code, logout.json()["error"]["code"]), (403, "INVALID_CSRF_TOKEN"))

    def test_users_me_returns_the_authenticated_user(self):
        self.register()
        token = self.login().json()["access_token"]

        response = self.client.get("/users/me", headers={"Authorization": f"Bearer {token}"})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["email"], self.registration["email"])
        self.assertNotIn("password_hash", response.json())

    def test_inactive_user_cannot_access_protected_routes(self):
        self.register()
        token = self.login().json()["access_token"]
        self.users.users_by_email[self.registration["email"]].is_active = False

        response = self.client.get("/users/me", headers={"Authorization": f"Bearer {token}"})

        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.json()["error"]["code"], "USER_INACTIVE")

    def test_invalid_and_expired_jwts_are_rejected(self):
        self.register()
        user = self.users.users_by_email[self.registration["email"]]
        expired_token = jwt.encode(
            {"sub": str(user.id), "type": "access", "exp": utc_now() - timedelta(seconds=1)},
            settings.secret_key,
            algorithm=settings.jwt_algorithm,
        )

        cases = {
            "not-a-jwt": "INVALID_ACCESS_TOKEN",
            expired_token: "EXPIRED_TOKEN",
        }
        for token, expected_error_code in cases.items():
            with self.subTest(token=token):
                response = self.client.get("/users/me", headers={"Authorization": f"Bearer {token}"})
                self.assertEqual(response.status_code, 401)
                self.assertEqual(response.json()["error"]["code"], expected_error_code)

    def test_authentication_e2e_register_login_and_current_user(self):
        registered = self.register()
        self.assertEqual(registered.status_code, 201)

        logged_in = self.login()
        self.assertEqual(logged_in.status_code, 200)

        current_user = self.client.get(
            "/users/me",
            headers={"Authorization": f"Bearer {logged_in.json()['access_token']}"},
        )
        self.assertEqual(current_user.status_code, 200)
        self.assertEqual(current_user.json()["id"], registered.json()["id"])

    def test_password_reset_does_not_reveal_account_or_delivery_status(self):
        user = User(id=uuid4(), email=self.registration["email"], name="Person", password_hash="hash", is_active=True)
        self.users.users_by_email[user.email] = user
        self.users.users_by_id[str(user.id)] = user

        from src.core.email import EmailDeliveryError
        with patch.object(AuthService, "send_one_time_token", new=AsyncMock(side_effect=EmailDeliveryError("mail provider unavailable"))):
            known = self.client.post("/users/password-reset/request", json={"email": user.email})
        unknown = self.client.post("/users/password-reset/request", json={"email": "missing@example.com"})

        self.assertEqual(known.status_code, 202)
        self.assertEqual(known.json(), {"accepted": True})
        self.assertEqual((unknown.status_code, unknown.json()), (202, {"accepted": True}))

    def test_verification_confirms_the_user_without_exposing_a_token(self):
        user = User(id=uuid4(), email=self.registration["email"], name="Person", password_hash="hash", email_verified=False, is_active=True)
        self.users.users_by_email[user.email] = user
        self.users.users_by_id[str(user.id)] = user

        with patch.object(AuthService, "consume_one_time_token", new=AsyncMock(return_value=user)) as consume:
            response = self.client.post("/users/email-verification/confirm", json={"token": "a" * 32})

        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()["email_verified"])
        consume.assert_awaited_once_with("a" * 32, TokenPurpose.EMAIL_VERIFICATION)

    def test_browser_contract_routes_are_available(self):
        registered_routes = []
        for route in app.routes:
            registered_routes.extend(getattr(getattr(route, "original_router", None), "routes", [route]))
        routes = {(method, route.path) for route in registered_routes for method in getattr(route, "methods", set())}
        expected = {
            ("POST", "/auth/password/reset/request"),
            ("POST", "/auth/password/reset/confirm"),
            ("POST", "/auth/email/verify"),
            ("POST", "/auth/email/resend"),
            ("POST", "/auth/password/change"),
        }
        self.assertTrue(expected.issubset(routes))

    def test_oauth_links_the_provider_subject_once_and_rejects_email_identity_conflicts(self):
        session = OAuthIdentitySession()
        users = InMemoryUserRepository()
        service = AuthService(session, users)
        profile = SimpleNamespace(email="person@example.com", name="Person", provider_account_id="google-subject-1")

        _, first_refresh = __import__("asyncio").run(service.login_oauth("google", profile))
        self.assertTrue(first_refresh)
        self.assertEqual(len(session.accounts), 1)
        linked_user_id = session.accounts[0].user_id
        _, second_refresh = __import__("asyncio").run(service.login_oauth("google", profile))
        self.assertTrue(second_refresh)
        self.assertEqual(len(session.accounts), 1)
        self.assertEqual(session.accounts[0].user_id, linked_user_id)

        __import__("asyncio").run(users.create_user(User(email="other@example.com", name="Other", password_hash="hash")))
        conflicting = SimpleNamespace(email="other@example.com", name="Other", provider_account_id="google-subject-1")
        with self.assertRaisesRegex(Exception, "linked to a different user"):
            __import__("asyncio").run(service.login_oauth("google", conflicting))

    def test_change_password_clears_session_cookies_and_revokes_all_sessions(self):
        self.register()
        for index, endpoint in enumerate(("/auth/password/change", "/users/me/password")):
            current_password = self.registration["password"] if index == 0 else "changed-pass1"
            new_password = "changed-pass1" if index == 0 else "changed-pass2"
            login = self.login(password=current_password)
            self.assertEqual(login.status_code, 200)
            access_token = login.json()["access_token"]
            user = self.users.users_by_email[self.registration["email"]]

            wrong = self.client.post(
                endpoint,
                headers={"Authorization": f"Bearer {access_token}"},
                json={"currentPassword": "wrong-password1", "newPassword": new_password},
            )
            self.assertEqual((wrong.status_code, wrong.json()["error"]["code"]), (401, "INVALID_CREDENTIALS"))

            with patch.object(AuthService, "revoke_all", new=AsyncMock()) as revoke_all:
                changed = self.client.post(
                    endpoint,
                    headers={"Authorization": f"Bearer {access_token}"},
                    json={"currentPassword": current_password, "newPassword": new_password},
                )

            self.assertEqual(changed.status_code, 204)
            revoke_all.assert_awaited_once_with(user.id)
            cookies = changed.headers.get_list("set-cookie")
            refresh_cookie = next(cookie for cookie in cookies if cookie.startswith(f"{settings.refresh_cookie_name}="))
            csrf_cookie = next(cookie for cookie in cookies if cookie.startswith(f"{settings.csrf_cookie_name}="))
            self.assertIn("Max-Age=0", refresh_cookie)
            self.assertIn("Path=/auth", refresh_cookie)
            self.assertIn("Max-Age=0", csrf_cookie)
            self.assertIn("Path=/", csrf_cookie)

    def test_oauth_removes_only_unverified_passwords_and_prior_sessions(self):
        async def scenario(verified):
            session = OAuthIdentitySession()
            service = AuthService(session, self.users)
            email = f"oauth-{verified}@example.com"
            self.assertEqual(self.register(email=email).status_code, 201)
            user = await self.users.get_user_by_email(email)
            user.email_verified = verified
            password_hash = user.password_hash
            credentials = UserLogin(email=email, password=self.registration["password"])
            first_login = await service.login(credentials)
            second_login = await service.login(credentials)
            self.assertIsNotNone(first_login)
            self.assertIsNotNone(second_login)
            _, (_, first) = first_login
            _, (_, second) = second_login
            previous = list(session.sessions)
            other = await self.users.create_user(User(email=f"other-{verified}@example.com", name="Other"))
            await service.issue_session(other)
            profile = SimpleNamespace(email=email, name="Person", provider_account_id=f"subject-{verified}")

            # OAuth wins while a verified password login is waiting for the row lock.
            ready, resume = asyncio.Event(), asyncio.Event()
            locked_read = self.users.get_user_by_id_for_update

            async def delayed_locked_read(user_id):
                ready.set()
                await resume.wait()
                return await locked_read(user_id)

            with patch.object(self.users, "get_user_by_id_for_update", side_effect=delayed_locked_read):
                pending_login = asyncio.create_task(service.login(credentials))
                await ready.wait()
            response, oauth_refresh = await service.login_oauth("google", profile)
            resume.set()
            concurrent_login = await pending_login
            self.assertEqual(concurrent_login is not None, verified)

            self.assertTrue(user.email_verified)
            self.assertEqual(user.password_hash, password_hash if verified else None)
            self.assertTrue(all((token.revoked_at is None) == verified for token in previous))
            self.assertTrue(all(token.revoked_at is None for token in session.sessions if token not in previous))
            self.assertEqual(len(session.sessions), 5 if verified else 4)
            self.assertTrue(oauth_refresh)
            self.assertNotIn("password_hash", response["user"])
            self.assertEqual(self.login(email=email).status_code, 200 if verified else 401)
            if not verified:
                self.assertIsNone(await service.refresh(first))
                self.assertIsNone(await service.refresh(second))

        for verified in (False, True):
            with self.subTest(email_verified=verified):
                asyncio.run(scenario(verified))
