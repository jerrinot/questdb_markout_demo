# One image serves both demo processes; compose picks the command.
# Rust + Cython toolchain is only needed while the 5.0 client builds from
# the vendored submodule; drop rustup once the client ships on PyPI.
FROM python:3.13-bookworm

COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
ENV PATH="/root/.cargo/bin:${PATH}"

WORKDIR /app
COPY pyproject.toml uv.lock ./
COPY vendor ./vendor
RUN uv sync --frozen

COPY ingest.py dashboard.py markout_sql.py ./
COPY game ./game
RUN uv run python game/make_sprites.py
# The image's build-time environment is final; never re-resolve at startup.
ENV UV_NO_SYNC=1
ENV QDB_CONF="ws::addr=questdb:9000;"
CMD ["uv", "run", "ingest.py"]
