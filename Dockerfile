# One container with everything: the server and its admin client, PostgreSQL with pgvector, and
# Ollama with the embedding model, on the CPU or an NVIDIA GPU. docker/entrypoint.sh starts and
# stops the three.
# Build and run it with compose.app.yaml (see "Run it in Docker" in the README).

ARG NODE_IMAGE=node:26.14.0-trixie-slim
ARG OLLAMA_IMAGE=ollama/ollama:0.40.21
ARG POSTGRES_IMAGE=pgvector/pgvector:0.8.7-pg18-trixie
# cuda: Ollama with its CPU and NVIDIA CUDA libraries, using a GPU when the container gets one
# (compose.gpu.yaml). cpu: the CPU libraries only, 2.5 GB smaller.
ARG OLLAMA_LIBS=cuda

# The admin client, built into node/wwwroot as angular.json says.
FROM ${NODE_IMAGE} AS client
WORKDIR /src/client
COPY client/package.json client/package-lock.json ./
RUN npm ci
COPY client/ ./
RUN npm run build

# The server's packages, without the type checker.
FROM ${NODE_IMAGE} AS server
WORKDIR /src/node
COPY node/package.json node/package-lock.json ./
RUN npm ci --omit=dev

# The embedding model, pulled at build time so the container needs no download to start.
FROM ${OLLAMA_IMAGE} AS model
ENV OLLAMA_MODELS=/models
RUN ollama serve & \
    for i in $(seq 1 30); do ollama list >/dev/null 2>&1 && break; sleep 1; done && \
    ollama pull qwen3-embedding:0.6b

# Ollama's libraries, by OLLAMA_LIBS. Left out either way: the headers, MLX's CUDA build (1.9 GB,
# for the models of Ollama's MLX engine, not this one) and Vulkan (Docker Desktop doesn't pass
# AMD or Intel GPUs to containers).
FROM model AS ollama-cpu
RUN mkdir /ollama && cp -a /usr/lib/ollama/*.so* /usr/lib/ollama/llama-server /ollama/
FROM ollama-cpu AS ollama-cuda
RUN cp -a /usr/lib/ollama/cuda_v12 /usr/lib/ollama/cuda_v13 /ollama/
FROM ollama-${OLLAMA_LIBS} AS ollama-libs

FROM ${POSTGRES_IMAGE}

# libatomic for Node; certificates for Ollama (Node brings its own).
RUN apt-get update \
 && apt-get install -y --no-install-recommends libatomic1 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Node: the binary is all the server needs (it runs the TypeScript directly).
COPY --from=server /usr/local/bin/node /usr/local/bin/node
COPY --from=model /usr/bin/ollama /usr/bin/ollama
COPY --from=ollama-libs /ollama /usr/lib/ollama
COPY --from=model /models /usr/share/ollama/models

RUN useradd --system --create-home --home-dir /home/app app
WORKDIR /app/node
COPY --from=server /src/node/node_modules ./node_modules
COPY node/package.json node/sources.json ./
COPY node/src ./src
# A local store snapshot, if node/snapshot has one; otherwise a new database downloads it.
COPY node/snapshot ./snapshot
COPY --from=client /src/node/wwwroot ./wwwroot
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/ideablade-docs
COPY docker/ollama-watchdog.mjs /usr/local/lib/ideablade-docs/

ENV NODE_ENV=production \
    PUBLIC_URL=http://localhost:5280 \
    PORT=5280 \
    OLLAMA_MODELS=/usr/share/ollama/models \
    OLLAMA_HOST=127.0.0.1:11434 \
    OLLAMA_NO_CLOUD=true \
    # What the NVIDIA runtime needs to give a container the GPU, as in Ollama's own image.
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility \
    LD_LIBRARY_PATH=/usr/local/nvidia/lib:/usr/local/nvidia/lib64 \
    POSTGRES_USER=ideablade_docs \
    POSTGRES_DB=ideablade_docs

EXPOSE 5280
# PostgreSQL's data, and the database password the entrypoint makes on the first start.
VOLUME /var/lib/postgresql
STOPSIGNAL SIGTERM
ENTRYPOINT ["ideablade-docs"]
