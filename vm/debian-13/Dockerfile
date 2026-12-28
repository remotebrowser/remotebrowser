# The guest image for the QEMU browser VMs: a Debian system with a kernel and
# initrd for direct boot, systemd as init, and services for a headful Chromium
# on labwc that serves CDP on port 9222. QEMU shows its screen over VNC.
# The browser reaches the internet only through tinyproxy.
# vm/build-debian-13.sh turns this into a disk image; it never runs as a
# container. The services are in vm/linux/files, for any Linux image.

# cdp-trace (vm/linux/src/cdp-trace.c), built on the same system, so the
# image itself needs no compiler.
FROM debian:trixie AS cdp-trace
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev
COPY linux/src/cdp-trace.c /src/
RUN cc -O2 -Wall -Wextra -o /src/cdp-trace /src/cdp-trace.c

FROM debian:trixie

ENV DEBIAN_FRONTEND=noninteractive

# The kernel, systemd, and the guest networking and firewall. Not Debian's
# cloud kernel, which has no driver for the virtual GPU. The guest agent and
# hwclock set the clock after the host resumes a suspended VM.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        "linux-image-$(dpkg --print-architecture)" initramfs-tools \
        systemd systemd-sysv dbus kmod udev \
        iproute2 nftables tinyproxy ca-certificates curl socat nano tzdata \
        qemu-guest-agent util-linux-extra \
    && rm -rf /var/lib/apt/lists/*

# Pacific time by default, which follows daylight saving (PST and PDT). The
# browser reports this zone to the pages it opens.
RUN ln -sf /usr/share/zoneinfo/America/Los_Angeles /etc/localtime \
    && echo America/Los_Angeles >/etc/timezone

# Debian's Chromium, for amd64 and arm64, plus fonts that most sites expect,
# and labwc on the virtual GPU, which sets the screen size and scale live.
# seatd lets labwc open the GPU and the input devices without root.
# The virtual GPU has no 3D, so Mesa's llvmpipe (in libgl1-mesa-dri) draws
# GL, and WebGL, on the CPU.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        chromium labwc wlr-randr seatd xkb-data \
        libgl1-mesa-dri libegl-mesa0 \
        fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
        fonts-roboto fonts-open-sans fonts-lato fonts-cantarell fonts-firacode \
        fonts-freefont-ttf fonts-hack fonts-jetbrains-mono \
    && rm -rf /var/lib/apt/lists/*

# Google Chrome, which a launch may pick instead of Chromium (see
# src/vm/browser-app.js), from Google's repository, for amd64 and arm64.
RUN install -d /etc/apt/keyrings \
    && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub -o /etc/apt/keyrings/google-chrome.asc \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/google-chrome.asc] https://dl.google.com/linux/chrome/deb/ stable main" \
        >/etc/apt/sources.list.d/google-chrome.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends google-chrome-stable \
    && rm -rf /var/lib/apt/lists/*

# The browser runs as this user, so its own sandbox stays on.
RUN useradd --create-home --shell /usr/sbin/nologin browser

COPY linux/files/ /
COPY debian-13/files/ /
COPY --from=cdp-trace /src/cdp-trace /usr/local/bin/cdp-trace

# Chromium is not enabled: chromium-start.timer starts it, once a VM starts
# from the snapshot.
RUN systemctl enable systemd-networkd nftables tinyproxy tinyproxy-upstream.path \
        screen-resolution.path screen-scale.path seatd display cdp-proxy net-usage guest-ready \
        chromium-start.timer browser-update.path \
    # Nothing in the VM needs these, and each one slows the boot.
    && systemctl mask systemd-networkd-wait-online apt-daily.timer apt-daily-upgrade.timer \
        e2scrub_reap getty@tty1 \
    # A random machine id per boot, instead of one baked into the image.
    && truncate -s 0 /etc/machine-id \
    # The upstream proxy may hold a password, which the browser must not read.
    && install -d -m 0700 /etc/remotebrowser/proxy \
    # The host writes the packages of a browser update here.
    && install -d -m 0700 /var/cache/browser-update
