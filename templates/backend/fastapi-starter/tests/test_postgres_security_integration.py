"""Concurrency and replay contracts that require PostgreSQL's real semantics.

They are deliberately opt-in so a contributor can run the regular unit suite
without a local database. CI sets POSTGRES_INTEGRATION_TESTS=1 after applying
the Alembic migrations.
"""
import asyncio
import os
import re
import unittest
from base64 import urlsafe_b64encode
from dataclasses import replace
from datetime import timedelta
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from urllib.parse import parse_qs, urlparse

from sqlalchemy import func, select, text

from src.core.config import settings
from src.core.config.settings import Settings
from src.core.exceptions import AppError
from src.db.base import Base
from src.db.database import SessionLocal, engine
from src.modules.auth import oauth
from src.modules.auth.security.tokens import token_hash
from src.modules.auth.service import AuthService
from src.modules.auth.security.password import verify_password_async
from src.modules.billing.service import BillingService
from src.modules.organizations import invitations, member_service, ownership_service
from src.modules.organizations.access import require_role
from src.modules.organizations.schemas import (
    AcceptInvite,
    InviteCreate,
    MembershipUpdate,
    OrganizationCreate,
    OwnershipTransfer,
)
from src.modules.organizations.service import create_organization
from src.modules.users import service as user_service
from src.modules.users.model import (
    BillingWebhookEvent,
    Invitation,
    Membership,
    MembershipRole,
    OAuthAccount,
    OAuthState,
    OneTimeToken,
    RefreshToken,
    Subscription,
    TokenPurpose,
    User,
)
from src.modules.users.repository import UserRepository
from src.modules.workspaces import service as workspace_service
from src.modules.users.model import Organization


@unittest.skipUnless(
    os.getenv("POSTGRES_INTEGRATION_TESTS") == "1",
    "set POSTGRES_INTEGRATION_TESTS=1 to run PostgreSQL integration contracts",
)
class PostgresSecurityIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertEqual(engine.dialect.name, "postgresql")
        await self._reset_database()

    async def asyncTearDown(self):
        await self._reset_database()
        # IsolatedAsyncioTestCase creates a loop per test. Dispose pooled
        # asyncpg connections so the next test never reuses another loop's
        # transport.
        await engine.dispose()

    async def _reset_database(self):
        # Table names originate in ORM metadata, not test input. CASCADE keeps
        # cleanup correct as security tables gain foreign-key relationships.
        names = ", ".join(table.name for table in reversed(Base.metadata.sorted_tables))
        async with SessionLocal() as db:
            await db.execute(text(f"TRUNCATE TABLE {names} RESTART IDENTITY CASCADE"))
            await db.commit()

    async def _create_session(self) -> tuple[dict, str]:
        async with SessionLocal() as db:
            users = UserRepository(db)
            user = await users.create_user(
                User(email="race@example.com", name="Race", password_hash="not-used", email_verified=True)
            )
            return await AuthService(db, users).issue_session(user)

    async def test_personal_workspace_bootstrap_is_concurrent_and_unique(self):
        user = await self._create_user("personal-race@example.com")

        async def provision():
            async with SessionLocal() as db:
                current = await db.get(User, user.id)
                workspace = await workspace_service.ensure_personal_workspace(current, db)
                return workspace.id

        with patch.object(workspace_service, "settings", replace(settings, product_model="mixed")):
            identifiers = await asyncio.gather(provision(), provision())
        self.assertEqual(identifiers[0], identifiers[1])
        async with SessionLocal() as db:
            self.assertEqual(await db.scalar(select(func.count()).select_from(Organization).where(Organization.personal_owner_user_id == user.id)), 1)
            self.assertEqual(await db.scalar(select(func.count()).select_from(Membership).where(Membership.organization_id == identifiers[0])), 1)

    async def _create_user(
        self,
        email: str,
        *,
        verified: bool = True,
        password_hash: str | None = "not-used",
    ) -> User:
        async with SessionLocal() as db:
            return await UserRepository(db).create_user(
                User(
                    email=email,
                    name=email.split("@", 1)[0].title(),
                    password_hash=password_hash,
                    email_verified=verified,
                )
            )

    async def _create_organization(self, owner: User, slug: str):
        async with SessionLocal() as db:
            return await create_organization(
                OrganizationCreate(name=f"{slug} organization", slug=slug),
                owner,
                db,
            )

    async def _add_member(self, organization_id, user: User, role: MembershipRole) -> Membership:
        async with SessionLocal() as db:
            membership = Membership(
                organization_id=organization_id,
                user_id=user.id,
                role=role.value,
            )
            db.add(membership)
            await db.commit()
            await db.refresh(membership)
            return membership

    async def _refresh(self, raw_token: str):
        async with SessionLocal() as db:
            return await AuthService(db, UserRepository(db)).refresh(raw_token)

    async def test_refresh_claim_is_atomic_and_replay_revokes_the_rotated_session(self):
        _, refresh_token = await self._create_session()

        outcomes = await asyncio.gather(
            self._refresh(refresh_token),
            self._refresh(refresh_token),
        )
        successful = [outcome for outcome in outcomes if outcome is not None]
        self.assertEqual(len(successful), 1)

        # The loser observed a known-but-already-claimed token and revoked the
        # active replacement. This verifies replay behaviour across two real
        # asyncpg connections, rather than an in-memory session double.
        _, replacement = successful[0]
        self.assertIsNone(await self._refresh(replacement))

    async def test_oauth_revokes_a_refresh_replacement_with_an_uncommitted_rotation(self):
        user = await self._create_user("oauth-refresh-race@example.com", verified=False)
        async with SessionLocal() as db:
            _, original = await AuthService(db, UserRepository(db)).issue_session(user)

        ready, release = asyncio.Event(), asyncio.Event()
        oauth_started = asyncio.Event()
        oauth_pid = None

        async def rotate():
            async with SessionLocal() as db:
                commit = db.commit

                async def delayed_commit():
                    ready.set()
                    await release.wait()
                    await commit()

                with patch.object(db, "commit", side_effect=delayed_commit):
                    return await AuthService(db, UserRepository(db)).refresh(original)

        async def link():
            nonlocal oauth_pid
            async with SessionLocal() as db:
                oauth_pid = await db.scalar(text("SELECT pg_backend_pid()"))
                oauth_started.set()
                return await AuthService(db, UserRepository(db)).login_oauth("google", SimpleNamespace(
                    email=user.email, name=user.name, provider_account_id="race-subject",
                ))

        async def wait_for_block():
            await oauth_started.wait()
            async with SessionLocal() as db:
                while not await db.scalar(text("SELECT cardinality(pg_blocking_pids(:pid)) > 0"), {"pid": oauth_pid}):
                    await asyncio.sleep(0.01)

        rotation = asyncio.create_task(rotate())
        linking = None
        try:
            await asyncio.wait_for(ready.wait(), 5)
            linking = asyncio.create_task(link())
            # OAuth must begin invalidation before the rotation is committed.
            await asyncio.wait_for(wait_for_block(), 5)
        finally:
            release.set()
            outcomes = await asyncio.gather(rotation, *([linking] if linking else []), return_exceptions=True)
        for outcome in outcomes:
            if isinstance(outcome, BaseException):
                raise outcome
        _, replacement = outcomes[0]
        _, oauth_token = outcomes[1]
        async with SessionLocal() as db:
            tokens = (await db.execute(select(RefreshToken).where(RefreshToken.user_id == user.id))).scalars().all()
            by_hash = {token.token_hash: token for token in tokens}
            self.assertIsNotNone(by_hash[token_hash(original)].revoked_at)
            self.assertIsNotNone(by_hash[token_hash(replacement)].revoked_at)
            self.assertIsNone(by_hash[token_hash(oauth_token)].revoked_at)
            current = await db.get(User, user.id)
            self.assertTrue(current.email_verified)
            self.assertIsNone(current.password_hash)
        self.assertIsNone(await self._refresh(replacement))

    async def test_oauth_linking_clears_unverified_password_and_prior_refresh_over_http(self):
        import httpx
        from main import app
        from src.core import middleware as middleware_module

        enabled_settings = Settings(**{**oauth.settings.__dict__, "oauth_enabled": True})
        environment = {
            "OAUTH_GOOGLE_CLIENT_ID": "postgres-http-client",
            "OAUTH_GOOGLE_CLIENT_SECRET": "postgres-http-secret",
            "OAUTH_GOOGLE_AUTHORIZATION_URL": "https://oauth.test/authorize",
            "OAUTH_GOOGLE_TOKEN_URL": "https://oauth.test/token",
            "OAUTH_GOOGLE_USERINFO_URL": "https://oauth.test/userinfo",
            "OAUTH_GOOGLE_REDIRECT_URI": "https://api.test/auth/oauth/google/callback",
        }
        with patch.dict(os.environ, environment), patch.object(oauth, "settings", enabled_settings), patch.object(
            middleware_module,
            "settings",
            Settings(**{**middleware_module.settings.__dict__, "rate_limit_enabled": False}),
        ), patch.object(AuthService, "send_one_time_token", new=AsyncMock()):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://testserver",
            ) as client:
                for verified in (False, True):
                    with self.subTest(verified=verified):
                        email = f"http-oauth-{verified}@example.com"
                        password = "password123"
                        reg = await client.post("/auth/register", json={"email": email, "password": password, "name": "Person"})
                        self.assertEqual(reg.status_code, 201)
                        if verified:
                            async with SessionLocal() as db:
                                user = await UserRepository(db).get_user_by_email(email)
                                user.email_verified = True
                                await UserRepository(db).save(user)

                        logged = await client.post("/auth/login", json={"email": email, "password": password})
                        self.assertEqual(logged.status_code, 200)
                        prior_refresh = logged.cookies.get(settings.refresh_cookie_name)
                        prior_csrf = logged.cookies.get(settings.csrf_cookie_name)

                        start = await client.get("/auth/oauth/google/start", follow_redirects=False)
                        self.assertEqual(start.status_code, 307)
                        state = parse_qs(urlparse(start.headers["location"]).query)["state"][0]

                        def provider(url: str, *, data=None, headers=None):
                            if url == "https://oauth.test/token":
                                return {"access_token": "provider-token"}
                            return {
                                "sub": f"http-subject-{verified}",
                                "email": email,
                                "email_verified": True,
                                "name": "Person",
                            }

                        with patch.object(oauth, "_json_request", side_effect=provider):
                            cb = await client.get("/auth/oauth/google/callback", params={"code": "c1", "state": state})
                        self.assertEqual(cb.status_code, 303)

                        relogin = await client.post("/auth/login", json={"email": email, "password": password})
                        self.assertEqual(relogin.status_code, 200 if verified else 401)
                        refresh = await client.post(
                            "/auth/refresh",
                            cookies={
                                settings.refresh_cookie_name: prior_refresh,
                                settings.csrf_cookie_name: prior_csrf,
                            },
                            headers={"X-CSRF-Token": prior_csrf},
                        )
                        self.assertEqual(refresh.status_code, 200 if verified else 401)
                        if not verified:
                            # OAuth revoked that token without rotating it, so
                            # it says nothing about the owner's new session.
                            self.assertIsNotNone(
                                await self._refresh(cb.cookies.get(settings.refresh_cookie_name))
                            )

    async def test_oauth_state_uses_real_postgres_claiming_and_s256_pkce(self):
        enabled_settings = Settings(**{**oauth.settings.__dict__, "oauth_enabled": True})
        provider_calls: list[tuple[str, dict[str, str] | None]] = []

        def provider_response(url: str, *, data=None, headers=None):
            provider_calls.append((url, data))
            if url == "https://oauth.test/token":
                self.assertIsNotNone(data)
                self.assertIn("code_verifier", data)
                return {"access_token": "provider-access-token"}
            if url == "https://oauth.test/userinfo":
                return {"sub": "google-subject-1", "email": "oauth@example.com", "email_verified": True, "name": "OAuth User"}
            raise AssertionError(f"unexpected OAuth URL: {url}")

        environment = {
            "OAUTH_GOOGLE_CLIENT_ID": "postgres-integration-client",
            "OAUTH_GOOGLE_CLIENT_SECRET": "postgres-integration-secret",
            "OAUTH_GOOGLE_AUTHORIZATION_URL": "https://oauth.test/authorize",
            "OAUTH_GOOGLE_TOKEN_URL": "https://oauth.test/token",
            "OAUTH_GOOGLE_USERINFO_URL": "https://oauth.test/userinfo",
            "OAUTH_GOOGLE_REDIRECT_URI": "https://api.test/auth/oauth/google/callback",
        }
        with patch.dict(os.environ, environment), patch.object(oauth, "settings", enabled_settings), patch.object(
            oauth, "_json_request", side_effect=provider_response
        ):
            async with SessionLocal() as db:
                start = await oauth.oauth_start("google", db)
            query = parse_qs(urlparse(start.headers["location"]).query)
            state = query["state"][0]
            challenge = query["code_challenge"][0]
            self.assertEqual(query["code_challenge_method"], ["S256"])

            async def callback():
                async with SessionLocal() as db:
                    return await oauth.oauth_callback("google", "code-1", state, db, UserRepository(db))

            outcomes = await asyncio.gather(callback(), callback(), return_exceptions=True)

        successes = [outcome for outcome in outcomes if not isinstance(outcome, Exception)]
        failures = [outcome for outcome in outcomes if isinstance(outcome, Exception)]
        self.assertEqual(len(successes), 1)
        self.assertEqual(successes[0].status_code, 303)
        self.assertEqual(len(failures), 1)
        self.assertIsInstance(failures[0], AppError)
        self.assertEqual(failures[0].code, "OAUTH_STATE_INVALID")
        self.assertEqual([url for url, _ in provider_calls], ["https://oauth.test/token", "https://oauth.test/userinfo"])

        async with SessionLocal() as db:
            record = (await db.execute(select(OAuthState).where(OAuthState.state_hash == token_hash(state)))).scalar_one()
        self.assertIsNotNone(record.used_at)
        self.assertEqual(
            urlsafe_b64encode(sha256(record.code_verifier.encode()).digest()).rstrip(b"=").decode(),
            challenge,
        )

    async def test_reset_and_verification_tokens_are_single_use_and_revoke_sessions(self):
        user = await self._create_user("recover@example.com", verified=False, password_hash="not-used")
        async with SessionLocal() as db:
            users = UserRepository(db)
            auth = AuthService(db, users)
            _, refresh_token = await auth.issue_session(user)
            superseded = await auth.create_one_time_token(user, TokenPurpose.PASSWORD_RESET)
            reset_token = await auth.create_one_time_token(user, TokenPurpose.PASSWORD_RESET)
            self.assertIsNone(await auth.consume_one_time_token(superseded, TokenPurpose.PASSWORD_RESET))

        async with SessionLocal() as db:
            await user_service.confirm_password_reset(
                SimpleNamespace(token=reset_token, new_password="new-password2"),
                db,
                UserRepository(db),
            )
            stored = await UserRepository(db).get_user_by_id(user.id)
            self.assertTrue(await verify_password_async("new-password2", stored.password_hash or ""))
            self.assertIsNone(
                await AuthService(db, UserRepository(db)).consume_one_time_token(
                    reset_token, TokenPurpose.PASSWORD_RESET
                )
            )

        self.assertIsNone(await self._refresh(refresh_token))

        async with SessionLocal() as db:
            verification_token = await AuthService(db, UserRepository(db)).create_one_time_token(
                user, TokenPurpose.EMAIL_VERIFICATION
            )
        async with SessionLocal() as db:
            verified_user = await user_service.confirm_verification(
                SimpleNamespace(token=verification_token), db, UserRepository(db)
            )
            self.assertTrue(verified_user.email_verified)
            with self.assertRaises(AppError) as replay:
                await user_service.confirm_verification(
                    SimpleNamespace(token=verification_token), db, UserRepository(db)
                )
            self.assertEqual(replay.exception.code, "INVALID_VERIFICATION_TOKEN")

        async with SessionLocal() as db:
            token_count = await db.scalar(select(func.count()).select_from(OneTimeToken))
            self.assertEqual(token_count, 3)

    async def test_invitations_enforce_recipient_binding_and_idempotent_acceptance(self):
        owner = await self._create_user("owner@example.com")
        invited = await self._create_user("invited@example.com")
        stranger = await self._create_user("stranger@example.com")
        organization = await self._create_organization(owner, "invite-security")
        delivered: list[str] = []

        with patch.object(
            invitations,
            "send_secure_email",
            new=AsyncMock(side_effect=lambda **message: delivered.append(message["body"])),
        ):
            async with SessionLocal() as db:
                result = await invitations.invite(
                    organization.id,
                    InviteCreate(email=invited.email, role=MembershipRole.BILLING),
                    owner,
                    db,
                )
        self.assertFalse(result["accepted"])
        self.assertEqual(len(delivered), 1)
        raw_token = re.search(r"token:\s*(\S+)", delivered[0], re.IGNORECASE).group(1)

        async with SessionLocal() as db:
            await invitations.accept_invitation(AcceptInvite(token=raw_token), invited, db)
        async with SessionLocal() as db:
            # A retry by the intended recipient has no side effects.
            await invitations.accept_invitation(AcceptInvite(token=raw_token), invited, db)
            membership = (
                await db.execute(
                    select(Membership).where(
                        Membership.organization_id == organization.id,
                        Membership.user_id == invited.id,
                    )
                )
            ).scalar_one()
            self.assertEqual(membership.role, MembershipRole.BILLING.value)
            with self.assertRaises(AppError) as foreign_acceptance:
                await invitations.accept_invitation(AcceptInvite(token=raw_token), stranger, db)
            self.assertEqual(foreign_acceptance.exception.code, "INVALID_INVITATION")
            invitation = (await db.execute(select(Invitation))).scalar_one()
            self.assertIsNotNone(invitation.accepted_at)

    async def test_rbac_and_ownership_guards_persist_their_role_boundaries(self):
        owner = await self._create_user("owner@example.com")
        admin = await self._create_user("admin@example.com")
        billing = await self._create_user("billing@example.com")
        member = await self._create_user("member@example.com")
        outsider = await self._create_user("outsider@example.com")
        organization = await self._create_organization(owner, "rbac-security")
        admin_membership = await self._add_member(organization.id, admin, MembershipRole.ADMIN)
        await self._add_member(organization.id, billing, MembershipRole.BILLING)
        await self._add_member(organization.id, member, MembershipRole.MEMBER)

        async with SessionLocal() as db:
            for permitted in (owner, admin, billing):
                await require_role(
                    organization.id,
                    permitted,
                    db,
                    {MembershipRole.OWNER, MembershipRole.ADMIN, MembershipRole.BILLING},
                )
            for forbidden, code in ((member, "INSUFFICIENT_ROLE"), (outsider, "MEMBERSHIP_REQUIRED")):
                with self.assertRaises(AppError) as denied:
                    await require_role(
                        organization.id,
                        forbidden,
                        db,
                        {MembershipRole.OWNER, MembershipRole.ADMIN, MembershipRole.BILLING},
                    )
                self.assertEqual(denied.exception.code, code)

        async with SessionLocal() as db:
            await ownership_service.transfer_ownership(
                organization.id, OwnershipTransfer(user_id=admin.id), owner, db
            )
        async with SessionLocal() as db:
            memberships = {
                membership.user_id: membership.role
                for membership in (
                    await db.execute(
                        select(Membership).where(Membership.organization_id == organization.id)
                    )
                ).scalars()
            }
            self.assertEqual(memberships[admin.id], MembershipRole.OWNER.value)
            self.assertEqual(memberships[owner.id], MembershipRole.ADMIN.value)
            with self.assertRaises(AppError) as owner_removal:
                await member_service.remove_member(organization.id, admin_membership.id, owner, db)
            self.assertEqual(owner_removal.exception.code, "OWNER_REQUIRED")
            with self.assertRaises(AppError) as owner_role_change:
                await member_service.update_member_role(
                    organization.id,
                    admin_membership.id,
                    MembershipUpdate(role=MembershipRole.MEMBER),
                    owner,
                    db,
                )
            self.assertEqual(owner_role_change.exception.code, "OWNER_ROLE_PROTECTED")

    async def _interleave(self, first, second):
        """Hold ``first`` before its commit until ``second`` waits for one of its locks.

        The commit flushes the audit event, whose foreign key needs the actor's
        user row, so a conflicting lock order ends in a deadlock.
        """
        ready, release = asyncio.Event(), asyncio.Event()

        async def run_first():
            async with SessionLocal() as db:
                commit = db.commit

                async def delayed_commit():
                    ready.set()
                    await release.wait()
                    await commit()

                with patch.object(db, "commit", side_effect=delayed_commit):
                    await first(db)

        async def run_second():
            async with SessionLocal() as db:
                await second(db)

        tasks = [asyncio.create_task(run_first())]
        try:
            await asyncio.wait_for(ready.wait(), timeout=5)
            tasks.append(asyncio.create_task(run_second()))
            async with asyncio.timeout(5), SessionLocal() as db:
                while not await db.scalar(text(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                )):
                    await db.rollback()
                    await asyncio.sleep(0.01)
        finally:
            release.set()
            outcomes = await asyncio.gather(*tasks, return_exceptions=True)
        return outcomes

    async def test_member_changes_do_not_deadlock_with_transfer_or_deactivation(self):
        for name in ("role", "removal", "deactivation"):
            with self.subTest(name):
                await self._reset_database()
                owner = await self._create_user("lock-owner@example.com")
                admin = await self._create_user("lock-admin@example.com")
                member = await self._create_user("lock-member@example.com")
                organization = await self._create_organization(owner, "locks")
                await self._add_member(organization.id, admin, MembershipRole.ADMIN)
                membership = await self._add_member(organization.id, member, MembershipRole.MEMBER)

                async def change(db):
                    if name == "removal":
                        await member_service.remove_member(organization.id, membership.id, owner, db)
                    else:
                        await member_service.update_member_role(
                            organization.id, membership.id, MembershipUpdate(role=MembershipRole.ADMIN), owner, db
                        )

                async def compete(db):
                    if name == "deactivation":
                        await user_service.deactivate(owner, db)
                    else:
                        await ownership_service.transfer_ownership(
                            organization.id, OwnershipTransfer(user_id=admin.id), owner, db
                        )

                changed, competed = await self._interleave(change, compete)
                self.assertIsNone(changed)
                if name == "deactivation":
                    self.assertIsInstance(competed, AppError)
                    self.assertEqual(competed.code, "LAST_ACTIVE_OWNER")
                else:
                    self.assertIsNone(competed)

    async def test_verified_webhooks_are_deduplicated_and_cannot_rebind_customers(self):
        owner = await self._create_user("billing-owner@example.com")
        other_owner = await self._create_user("other-owner@example.com")
        organization = await self._create_organization(owner, "billing-security")
        other_organization = await self._create_organization(other_owner, "billing-other")
        config = replace(
            settings,
            stripe_secret_key="sk_test",
            stripe_webhook_secret="whsec_test",
            stripe_price_plans='{"price_pro":{"name":"pro","entitlements":{"api_calls":100}}}',
        )
        completed = SimpleNamespace(
            id="evt_checkout_1",
            type="checkout.session.completed",
            data=SimpleNamespace(
                object=SimpleNamespace(
                    metadata={"organization_id": str(organization.id)},
                    client_reference_id=str(organization.id),
                    customer="cus_security",
                )
            ),
        )
        with patch("src.modules.billing.service.stripe.Webhook.construct_event", return_value=completed):
            async with SessionLocal() as db:
                result = await BillingService(db, config).handle_webhook(b"signed", "signature")
                self.assertEqual(result, {"accepted": True, "duplicate": False})
            async with SessionLocal() as db:
                duplicate = await BillingService(db, config).handle_webhook(b"signed", "signature")
                self.assertEqual(duplicate, {"accepted": True, "duplicate": True})
                subscription = (
                    await db.execute(
                        select(Subscription).where(Subscription.organization_id == organization.id)
                    )
                ).scalar_one()
                self.assertEqual(subscription.provider_customer_id, "cus_security")
                self.assertEqual(
                    await db.scalar(select(func.count()).select_from(BillingWebhookEvent)), 1
                )

        async with SessionLocal() as db:
            db.add(
                Subscription(
                    organization_id=other_organization.id,
                    provider="stripe",
                    provider_customer_id="cus_other",
                )
            )
            await db.commit()
        mismatch = SimpleNamespace(
            id="evt_checkout_mismatch",
            type="checkout.session.completed",
            data=SimpleNamespace(
                object=SimpleNamespace(
                    metadata={"organization_id": str(other_organization.id)},
                    client_reference_id=str(other_organization.id),
                    customer="cus_different",
                )
            ),
        )
        with patch("src.modules.billing.service.stripe.Webhook.construct_event", return_value=mismatch):
            async with SessionLocal() as db:
                with self.assertRaises(AppError) as rejected:
                    await BillingService(db, config).handle_webhook(b"signed", "signature")
                self.assertEqual(rejected.exception.code, "BILLING_CUSTOMER_MISMATCH")
                self.assertIsNone(
                    await db.scalar(
                        select(BillingWebhookEvent.id).where(
                            BillingWebhookEvent.provider_event_id == "evt_checkout_mismatch"
                        )
                    )
                )

    async def test_github_callback_rejects_expired_state_and_links_the_verified_account(self):
        enabled_settings = Settings(**{**oauth.settings.__dict__, "oauth_enabled": True})
        environment = {
            "OAUTH_GITHUB_CLIENT_ID": "postgres-integration-client",
            "OAUTH_GITHUB_CLIENT_SECRET": "postgres-integration-secret",
            "OAUTH_GITHUB_AUTHORIZATION_URL": "https://github.test/authorize",
            "OAUTH_GITHUB_TOKEN_URL": "https://github.test/token",
            "OAUTH_GITHUB_USERINFO_URL": "https://github.test/user",
            "OAUTH_GITHUB_REDIRECT_URI": "https://api.test/auth/oauth/github/callback",
        }
        calls: list[str] = []

        def provider_response(url: str, *, data=None, headers=None):
            calls.append(url)
            if url == "https://github.test/token":
                self.assertIsNotNone(data)
                self.assertGreaterEqual(len(data["code_verifier"]), 86)
                return {"access_token": "github-access"}
            if url == "https://github.test/user":
                return {"id": 42, "login": "octocat"}
            if url == "https://api.github.com/user/emails":
                return [{"email": "octocat@example.com", "primary": True, "verified": True}]
            raise AssertionError(f"unexpected OAuth URL: {url}")

        with patch.dict(os.environ, environment), patch.object(
            oauth, "settings", enabled_settings
        ), patch.object(oauth, "_json_request", side_effect=provider_response):
            async with SessionLocal() as db:
                start = await oauth.oauth_start("github", db)
            state = parse_qs(urlparse(start.headers["location"]).query)["state"][0]
            async with SessionLocal() as db:
                response = await oauth.oauth_callback(
                    "github", "code-1", state, db, UserRepository(db)
                )
                self.assertEqual(response.status_code, 303)
            async with SessionLocal() as db:
                account = (await db.execute(select(OAuthAccount))).scalar_one()
                user = await UserRepository(db).get_user_by_id(account.user_id)
                self.assertEqual((account.provider, account.provider_account_id), ("github", "42"))
                self.assertEqual(user.email, "octocat@example.com")
                self.assertTrue(user.email_verified)

            expired_state = "expired-github-state"
            async with SessionLocal() as db:
                db.add(
                    OAuthState(
                        provider="github",
                        state_hash=token_hash(expired_state),
                        code_verifier="v" * 86,
                        expires_at=oauth.utc_now() - timedelta(seconds=1),
                    )
                )
                await db.commit()
            async with SessionLocal() as db:
                with self.assertRaises(AppError) as expired:
                    await oauth.oauth_callback(
                        "github", "code-expired", expired_state, db, UserRepository(db)
                    )
                self.assertEqual(expired.exception.code, "OAUTH_STATE_INVALID")
        self.assertEqual(
            calls,
            [
                "https://github.test/token",
                "https://github.test/user",
                "https://api.github.com/user/emails",
            ],
        )

    async def test_concurrent_first_oauth_linking_resolves_to_one_user_and_account(self):
        profile = SimpleNamespace(
            email="first-link@example.com",
            name="First Link",
            provider_account_id="github-100",
        )
        barrier = asyncio.Barrier(2)
        original_get_by_email = UserRepository.get_user_by_email
        calls = 0

        async def synchronized_get_by_email(repository, email):
            nonlocal calls
            if calls < 2:
                calls += 1
                await barrier.wait()
            return await original_get_by_email(repository, email)

        async def login_once():
            async with SessionLocal() as db:
                return await AuthService(db, UserRepository(db)).login_oauth("github", profile)

        with patch.object(UserRepository, "get_user_by_email", synchronized_get_by_email):
            outcomes = await asyncio.gather(login_once(), login_once())
        self.assertEqual(len(outcomes), 2)
        self.assertTrue(all(refresh for _, refresh in outcomes))
        async with SessionLocal() as db:
            self.assertEqual(await db.scalar(select(func.count()).select_from(User)), 1)
            self.assertEqual(await db.scalar(select(func.count()).select_from(OAuthAccount)), 1)

    async def test_change_password_revokes_all_sessions_in_postgres_and_clears_cookies(self):
        import httpx
        from main import app
        from src.core import middleware as middleware_module
        from src.modules.auth.security.password import hash_password_async

        password = "initial-password1"
        user = await self._create_user(
            "changepass@example.com",
            verified=True,
            password_hash=await hash_password_async(password),
        )
        with patch.object(
            middleware_module,
            "settings",
            Settings(**{**middleware_module.settings.__dict__, "rate_limit_enabled": False}),
        ):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://testserver",
            ) as client:
                for index, endpoint in enumerate(("/auth/password/change", "/users/me/password")):
                    current_password = password if index == 0 else "updated-password1"
                    new_password = "updated-password1" if index == 0 else "updated-password2"
                    async with SessionLocal() as db:
                        auth = AuthService(db, UserRepository(db))
                        session_a, refresh_a = await auth.issue_session(user)
                        _, refresh_b = await auth.issue_session(user)

                    response = await client.post(
                        endpoint,
                        headers={"Authorization": f"Bearer {session_a['access_token']}"},
                        json={"currentPassword": current_password, "newPassword": new_password},
                    )
                    self.assertEqual(response.status_code, 204)
                    cookies = response.headers.get_list("set-cookie")
                    self.assertTrue(any(c.startswith(f"{settings.refresh_cookie_name}=") and "Max-Age=0" in c for c in cookies))
                    self.assertTrue(any(c.startswith(f"{settings.csrf_cookie_name}=") and "Max-Age=0" in c for c in cookies))
                    self.assertIsNone(await self._refresh(refresh_a))
                    self.assertIsNone(await self._refresh(refresh_b))

    async def test_password_change_cannot_overwrite_a_concurrent_oauth_verification(self):
        import httpx
        from main import app
        from src.core import middleware as middleware_module
        from src.modules.auth.security.password import hash_password_async

        email = "change-race@example.com"
        with patch.object(
            middleware_module,
            "settings",
            Settings(**{**middleware_module.settings.__dict__, "rate_limit_enabled": False}),
        ):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://testserver",
            ) as client:
                for endpoint in ("/auth/password/change", "/users/me/password"):
                    with self.subTest(endpoint):
                        await self._reset_database()
                        user = await self._create_user(
                            email, verified=False, password_hash=await hash_password_async("password123")
                        )
                        # login_oauth commits the link before securing the user.
                        # Start there, so its next commit clears the password.
                        async with SessionLocal() as db:
                            db.add(OAuthAccount(user_id=user.id, provider="google", provider_account_id="owner"))
                            await db.commit()
                            attacker, _ = await AuthService(db, UserRepository(db)).issue_session(user)
                        results = {}

                        async def verify(db):
                            _, results["oauth"] = await AuthService(db, UserRepository(db)).login_oauth(
                                "google",
                                SimpleNamespace(email=email, name="Owner", provider_account_id="owner"),
                            )

                        async def change(_db):
                            results["change"] = await client.post(
                                endpoint,
                                headers={"Authorization": f"Bearer {attacker['access_token']}"},
                                json={"currentPassword": "password123", "newPassword": "attacker-pass2"},
                            )

                        self.assertEqual(await self._interleave(verify, change), [None, None])

                        changed = results["change"]
                        self.assertEqual(changed.status_code, 401)
                        self.assertEqual(changed.json()["error"]["code"], "INVALID_CREDENTIALS")
                        async with SessionLocal() as db:
                            current = await db.get(User, user.id)
                            self.assertTrue(current.email_verified)
                            self.assertIsNone(current.password_hash)
                        for password in ("password123", "attacker-pass2"):
                            login = await client.post("/auth/login", json={"email": email, "password": password})
                            self.assertEqual(login.status_code, 401)
                        self.assertIsNotNone(await self._refresh(results["oauth"]))

    async def test_password_reset_revokes_a_session_refreshed_while_it_runs(self):
        import httpx
        from main import app
        from src.core import middleware as middleware_module

        email = "reset-race@example.com"
        revoke_all = AuthService.revoke_all
        with patch.object(
            middleware_module,
            "settings",
            Settings(**{**middleware_module.settings.__dict__, "rate_limit_enabled": False}),
        ):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://testserver",
            ) as client:
                for endpoint in ("/auth/password/reset/confirm", "/users/password-reset/confirm"):
                    with self.subTest(endpoint):
                        await self._reset_database()
                        user = await self._create_user(email)
                        async with SessionLocal() as db:
                            auth = AuthService(db, UserRepository(db))
                            _, stolen = await auth.issue_session(user)
                            reset_token = await auth.create_one_time_token(user, TokenPurpose.PASSWORD_RESET)
                        saved, revoke = asyncio.Event(), asyncio.Event()
                        rotated, release = asyncio.Event(), asyncio.Event()

                        async def delayed_revoke_all(service, user_id):
                            saved.set()
                            await revoke.wait()
                            await revoke_all(service, user_id)

                        async def rotate():
                            async with SessionLocal() as db:
                                commit = db.commit

                                async def delayed_commit():
                                    rotated.set()
                                    await release.wait()
                                    await commit()

                                with patch.object(db, "commit", side_effect=delayed_commit):
                                    return await AuthService(db, UserRepository(db)).refresh(stolen)

                        async def wait_for(done):
                            async with asyncio.timeout(5), SessionLocal() as db:
                                while not done() and not await db.scalar(text(
                                    "SELECT count(*) FROM pg_stat_activity "
                                    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                                )):
                                    await db.rollback()
                                    await asyncio.sleep(0.01)

                        with patch.object(AuthService, "revoke_all", new=delayed_revoke_all):
                            reset = asyncio.create_task(
                                client.post(endpoint, json={"token": reset_token, "newPassword": "new-password2"})
                            )
                            rotation = None
                            try:
                                await asyncio.wait_for(saved.wait(), 5)
                                rotation = asyncio.create_task(rotate())
                                # Either the refresh waits for the reset, or it is
                                # about to commit a session the reset cannot see.
                                await wait_for(rotated.is_set)
                                revoke.set()
                                await wait_for(reset.done)
                            finally:
                                revoke.set()
                                release.set()
                                await asyncio.gather(reset, *([rotation] if rotation else []), return_exceptions=True)

                        self.assertEqual(reset.result().status_code, 204)
                        self.assertIsNone(rotation.result())
                        async with SessionLocal() as db:
                            self.assertEqual(await db.scalar(
                                select(func.count()).select_from(RefreshToken).where(RefreshToken.revoked_at.is_(None))
                            ), 0)
                        login = await client.post("/auth/login", json={"email": email, "password": "new-password2"})
                        self.assertEqual(login.status_code, 200)
                        # Replaying the revoked token must not end the owner's new session.
                        self.assertIsNone(await self._refresh(stolen))
                        self.assertIsNotNone(await self._refresh(login.cookies.get(settings.refresh_cookie_name)))

    async def test_expired_oauth_states_are_pruned_while_valid_states_succeed(self):
        enabled_settings = Settings(**{**oauth.settings.__dict__, "oauth_enabled": True})
        environment = {
            "OAUTH_GOOGLE_CLIENT_ID": "postgres-cleanup-client",
            "OAUTH_GOOGLE_CLIENT_SECRET": "postgres-cleanup-secret",
            "OAUTH_GOOGLE_AUTHORIZATION_URL": "https://oauth.test/authorize",
            "OAUTH_GOOGLE_TOKEN_URL": "https://oauth.test/token",
            "OAUTH_GOOGLE_USERINFO_URL": "https://oauth.test/userinfo",
            "OAUTH_GOOGLE_REDIRECT_URI": "https://api.test/auth/oauth/google/callback",
        }

        def provider_response(url: str, *, data=None, headers=None):
            if url == "https://oauth.test/token":
                return {"access_token": "provider-access-token"}
            if url == "https://oauth.test/userinfo":
                return {"sub": "google-cleanup-1", "email": "cleanup@example.com", "email_verified": True, "name": "Cleanup"}
            raise AssertionError(f"unexpected OAuth URL: {url}")

        with patch.dict(os.environ, environment), patch.object(oauth, "settings", enabled_settings), patch.object(
            oauth, "_json_request", side_effect=provider_response
        ):
            expired_on_start = "expired-before-start"
            expired_on_callback = "expired-before-callback"
            async with SessionLocal() as db:
                db.add(
                    OAuthState(
                        provider="google",
                        state_hash=token_hash(expired_on_start),
                        code_verifier="v" * 86,
                        expires_at=oauth.utc_now() - timedelta(seconds=5),
                    )
                )
                await db.commit()
                start = await oauth.oauth_start("google", db)
            valid_state = parse_qs(urlparse(start.headers["location"]).query)["state"][0]

            async with SessionLocal() as db:
                self.assertIsNone(
                    (await db.execute(select(OAuthState).where(OAuthState.state_hash == token_hash(expired_on_start)))).scalar_one_or_none()
                )
                self.assertIsNotNone(
                    (await db.execute(select(OAuthState).where(OAuthState.state_hash == token_hash(valid_state)))).scalar_one_or_none()
                )
                db.add(
                    OAuthState(
                        provider="google",
                        state_hash=token_hash(expired_on_callback),
                        code_verifier="w" * 86,
                        expires_at=oauth.utc_now() - timedelta(seconds=5),
                    )
                )
                await db.commit()

            async with SessionLocal() as db:
                with self.assertRaises(AppError) as expired:
                    await oauth.oauth_callback("google", "code-expired", expired_on_callback, db, UserRepository(db))
                self.assertEqual(expired.exception.code, "OAUTH_STATE_INVALID")

            async with SessionLocal() as db:
                self.assertIsNone(
                    (await db.execute(select(OAuthState).where(OAuthState.state_hash == token_hash(expired_on_callback)))).scalar_one_or_none()
                )
                response = await oauth.oauth_callback("google", "code-valid", valid_state, db, UserRepository(db))
                self.assertEqual(response.status_code, 303)
