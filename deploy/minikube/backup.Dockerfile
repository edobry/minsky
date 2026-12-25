# The same PostgreSQL and pgvector as the database, plus WAL-G and Bun. ARM64 only.
# WAL-G publishes no image. This is its official release file, checked by checksum.
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS bun

FROM pgvector/pgvector:pg17@sha256:d2ef61f42ef767baa5a1475393303cc235bcd92febd9d7014eddb48b41f3bad0
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ADD --checksum=sha256:b137200f2adef0787ac5b460d0c2be56be0284811bbb42f5f8819daa82058223 --chmod=0755 \
  https://github.com/wal-g/wal-g/releases/download/v3.0.10/wal-g-pg-22.04-aarch64 \
  /usr/local/bin/wal-g
COPY backup.ts /backup.ts
RUN install -d -o postgres -g postgres -m 0700 /archive /state /scratch /restore
USER postgres
ENTRYPOINT ["bun", "/backup.ts"]
