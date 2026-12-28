"""Record which refresh tokens were rotated, to tell a replay from a revocation."""
from alembic import op
import sqlalchemy as sa

revision = "20261228_0011"
down_revision = "20261225_0010"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("refresh_tokens", sa.Column("replaced_by_id", sa.Uuid(), nullable=True))
    # Nothing recorded why earlier tokens were revoked. Point them to themselves
    # so replaying one still ends every session, as it did before this column.
    op.execute("UPDATE refresh_tokens SET replaced_by_id = id WHERE revoked_at IS NOT NULL")


def downgrade() -> None:
    op.drop_column("refresh_tokens", "replaced_by_id")
