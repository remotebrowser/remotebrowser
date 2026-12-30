FROM node:24-trixie AS send-fd
COPY vm/send-fd.c vm/build-send-fd.sh /src/
RUN /src/build-send-fd.sh && test -x /src/send-fd

FROM node:24-trixie-slim

# QEMU runs the browser VMs; only the system emulator for this architecture.
# zstd compresses the state of suspended VMs. The Docker CLI builds the VM
# image, through the host's Docker socket, and fetches registry tokens over TLS.
# ffmpeg encodes the videos of recorded tabs (src/vm/recording.js).
RUN apt-get update \
    && case "$(dpkg --print-architecture)" in arm64) qemu=qemu-system-arm ;; *) qemu=qemu-system-x86 ;; esac \
    && apt-get install -y --no-install-recommends "$qemu" qemu-system-modules-opengl qemu-utils zstd docker-cli docker-buildx ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY --chown=node:node src ./src
COPY --chown=node:node views ./views
COPY --chown=node:node public ./public
COPY --chown=node:node vm ./vm
COPY --chown=node:node bin ./bin
COPY --from=send-fd /src/send-fd ./vm/send-fd

# VM_DATA_DIR: the image builds, the snapshot that the server saves at
# startup, and the VMs. Mount it, writable, to keep it all across restarts,
# suspended browsers included.
RUN mkdir -p /app/.data/vm && chown -R node:node /app/.data

EXPOSE 3000

ARG GIT_REV=unknown
ENV GIT_REV=$GIT_REV
ENV NODE_ENV=production
ENV HOST=0.0.0.0
# So a one-off container runs `configure ...` for the app settings.
ENV PATH=/app/bin:$PATH
ENV HOME=/home/node
# The container may run as any user, who may not own HOME.
ENV DOCKER_CONFIG=/tmp/docker

USER node

CMD ["node", "src/index"]
