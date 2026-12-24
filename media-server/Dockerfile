# Stage 1: build libdatachannel and the media server.
FROM debian:bookworm-slim AS build

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential cmake git ca-certificates libssl-dev nlohmann-json3-dev \
 && rm -rf /var/lib/apt/lists/*

# libdatachannel is pinned to an exact release. The commit is checked too,
# because a tag can be moved after the fact and a commit hash cannot.
ARG LIBDATACHANNEL_TAG=v0.25.0
ARG LIBDATACHANNEL_COMMIT=af4d275e6a61ba3da7ed83dec8d2edb63f51a2bc

# This layer takes a few minutes and is cached. It is only rebuilt when the
# lines above change, not when the media server's own code changes.
RUN git clone --depth 1 --branch "${LIBDATACHANNEL_TAG}" \
      --recurse-submodules --shallow-submodules \
      https://github.com/paullouisageneau/libdatachannel.git /src/libdatachannel \
 && test "$(git -C /src/libdatachannel rev-parse HEAD)" = "${LIBDATACHANNEL_COMMIT}" \
 && cmake -S /src/libdatachannel -B /src/libdatachannel/build \
      -DCMAKE_BUILD_TYPE=Release -DNO_EXAMPLES=ON -DNO_TESTS=ON \
 && cmake --build /src/libdatachannel/build -j "$(nproc)" \
 && cmake --install /src/libdatachannel/build \
 && rm -rf /src/libdatachannel

WORKDIR /src/media-server
COPY CMakeLists.txt ./
COPY src ./src
COPY tests ./tests

# The unit test runs here. If it fails, no image is produced.
RUN cmake -S . -B build -DCMAKE_BUILD_TYPE=Release \
 && cmake --build build -j "$(nproc)" \
 && ctest --test-dir build --output-on-failure

# Stage 2: the image that runs. No compiler, only the binary and what it loads.
FROM debian:bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends libssl3 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /usr/local/lib/libdatachannel.so.0.25.0 /usr/local/lib/
COPY --from=build /src/media-server/build/media-server /usr/local/bin/media-server
# ldconfig creates the short library name the binary asks for.
RUN ldconfig

USER nobody
ENTRYPOINT ["media-server"]
