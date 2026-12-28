# Setup

This page shows how to run the latest development version of Remote Browser from source, on Linux or on macOS.

## Linux

You need:

- A Linux host, either x86_64 (Intel or AMD) or aarch64 (Arm).
- The latest [Node.js LTS](https://nodejs.org).
- [QEMU](https://www.qemu.org): `qemu-system-x86_64` (or `qemu-system-aarch64` on Arm) and `qemu-img`, with its D-Bus display
- [KVM](https://linux-kvm.org), and a user in the `kvm` group.
- [Docker](https://www.docker.com), to build the VM image.
- About 10 GB of free disk space, for building the VM image.
- [Zstandard](https://facebook.github.io/zstd/), to compress the suspended virtual machines.
- [XZ Utils](https://tukaani.org/xz/), to read Debian's list of browser packages.
- [FFmpeg](https://ffmpeg.org), to record the browser tabs as video.
- [libx264](https://www.videolan.org/developers/x264.html) for FFmpeg, or [OpenH264](https://www.openh264.org) as a fallback.
- A C compiler.

On Debian or Ubuntu, install them with:

```bash
sudo apt-get install qemu-system-x86 qemu-system-modules-opengl qemu-utils zstd xz-utils ffmpeg build-essential    # on Arm: qemu-system-arm
sudo usermod -aG kvm "$USER"                                                                                    # then log out and log back in
```

On Fedora, install them with:

```bash
sudo dnf install qemu-system-x86-core qemu-img qemu-ui-dbus qemu-device-display-virtio-gpu-pci zstd xz ffmpeg-free openh264 gcc    # on Arm: qemu-system-aarch64-core
sudo usermod -aG kvm "$USER"                                                                                                        # then log out and log back in
```

Get the source:

```bash
git clone https://github.com/remotebrowser/remotebrowser.git
cd remotebrowser
```

Install the dependencies:

```bash
npm install
```

This also compiles `vm/send-fd`, a small helper that passes sockets to QEMU. The API needs it to read where the mouse pointer is.

Check that your host can run the browser VMs:

```bash
vm/doctor.sh
```

It checks QEMU, KVM, Zstandard, FFmpeg, QEMU's D-Bus display, and `vm/send-fd`. If QEMU or KVM is missing, it stops with an error. The others only give a warning. Fix any problems before you continue.

Start Remote Browser:

```bash
npm start
```

At startup, the server builds the VM image and saves its snapshot by itself, if they are missing or out of date. The first run takes a while for this, but both are kept on disk in `.data/vm`, so later runs start quickly. See [Data directory](sandboxing.md#data-directory).

Then open `localhost:3000`.

Sign in with any email address. Because this setup has no SMTP server, it cannot email you a sign-in link. The server prints the link to its console. Open that link to continue.

If you start the server without `DATABASE_URL`, this setup falls back to [PGlite](https://pglite.dev/), an embedded Postgres. It keeps the database in `.data/pglite`.

## macOS

You need:

- A Mac with Apple silicon.
- The latest [Node.js LTS](https://nodejs.org).
- [QEMU](https://www.qemu.org): `qemu-system-aarch64` and `qemu-img`, with its D-Bus display
- Hypervisor.framework (HVF), which macOS has built in. QEMU uses it to run the VMs natively.
- [Docker](https://www.docker.com), to build the VM image. [Docker Desktop](https://www.docker.com/products/docker-desktop/) works, and so does another Docker engine.
- About 10 GB of free disk space, for building the VM image.
- [Zstandard](https://facebook.github.io/zstd/), to compress the suspended virtual machines.
- [XZ Utils](https://tukaani.org/xz/), to read Debian's list of browser packages.
- [FFmpeg](https://ffmpeg.org) with [libx264](https://www.videolan.org/developers/x264.html), to record the browser tabs as video.
- A C compiler (`xcode-select --install`).

Install them with your package manager. The QEMU binary must be signed with the `com.apple.security.hypervisor` entitlement, because macOS lets only such a binary use Hypervisor.framework. Without it, the VMs run only under slow emulation.

Get the source:

```bash
git clone https://github.com/remotebrowser/remotebrowser.git
cd remotebrowser
```

Install the dependencies:

```bash
npm install
```

This also compiles `vm/send-fd`, a small helper that passes sockets to QEMU. The API needs it to read where the mouse pointer is.

Check that your host can run the browser VMs:

```bash
vm/doctor.sh
```

It checks QEMU, Hypervisor.framework, the signature of QEMU, Zstandard, FFmpeg, QEMU's D-Bus display, and `vm/send-fd`. If QEMU or Hypervisor.framework is missing, or QEMU is not signed for it, it stops with an error. The others only give a warning. Fix any problems before you continue.

Start Remote Browser:

```bash
npm start
```

At startup, the server builds the VM image and saves its snapshot by itself, if they are missing or out of date. The first run takes a while for this, but both are kept on disk in `.data/vm`, so later runs start quickly. See [Data directory](sandboxing.md#data-directory).

Then open `localhost:3000`.

Sign in with any email address. Because this setup has no SMTP server, it cannot email you a sign-in link. The server prints the link to its console. Open that link to continue.

If you start the server without `DATABASE_URL`, this setup falls back to [PGlite](https://pglite.dev/), an embedded Postgres. It keeps the database in `.data/pglite`.
