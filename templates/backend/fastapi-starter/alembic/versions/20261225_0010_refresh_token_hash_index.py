"""Index refresh token lookups and enforce one row per token hash."""
from alembic import op

revision = "20261225_0010"
down_revision = "20261026_0009"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index(
        "ix_refresh_tokens_token_hash", "refresh_tokens", ["token_hash"], unique=True
    )


def downgrade() -> None:
    op.drop_index("ix_refresh_tokens_token_hash", table_name="refresh_tokens")
