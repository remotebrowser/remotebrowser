# VM

Each browser runs in its own virtual machine (VM). This page describes what is inside the VM of each guest OS. See [Sandboxing](sandboxing.md) for how the app prepares each OS and runs its VMs.

The launch page, and the [API](api.md), offer an OS once its snapshot is ready. Debian 13 is the default.

## Linux

Debian 13 (`debian-13`), Ubuntu 26.04 (`ubuntu-26.04`), and Fedora 44 (`fedora-44`) share one design. Each is a small system with systemd, and runs Chromium or Google Chrome.

### Image

The app builds the image of each Linux OS from its Dockerfile with Docker, such as `vm/debian-13/Dockerfile`. It copies in the services from `vm/linux/files`, and an OS may add its own in `vm/<os>/files`. Docker only installs the packages; the result never runs as a container. The image is a qcow2 disk, with its kernel and initrd, which QEMU boots directly.

- Ubuntu ships Chromium only as a snap, which does not install in a Docker build. So its image takes Chromium, and nothing else, from the [xtradeb PPA](https://launchpad.net/~xtradeb/+archive/ubuntu/apps), with the signing key in `vm/ubuntu-26.04/files/etc/apt`.
- Fedora's tinyproxy unit takes no flags, so its image adds a drop-in in `vm/fedora-44/files`.
- Each image also has Google Chrome, from Google's own repository.

The table below shows the sizes of one set of builds on x86_64, with the default `VM_MEMORY` of `4G`. It is only an example. The sizes change with each build, as the packages change.

|                              | Debian 13       | Ubuntu 26.04    | Fedora 44       |
| ---------------------------- | --------------- | --------------- | --------------- |
| Disk image (qcow2, on disk)  | 855 MiB         | 906 MiB         | 0.98 GiB        |
| Virtual disk size            | 4.51 GiB        | 4.61 GiB        | 4.99 GiB        |
| Kernel + initrd              | 11.6 + 35.0 MiB | 16.5 + 43.0 MiB | 18.1 + 33.0 MiB |
| Snapshot (mostly `vm.state`) | 348 MiB         | 406 MiB         | 377 MiB         |
| Image + snapshot             | ~1.25 GiB       | ~1.35 GiB       | ~1.45 GiB       |

To change what runs in the VMs, edit the files in `vm/linux/files`, or an OS's own Dockerfile. The app builds the images again at its next start.

### Services

The services are all in `vm/linux/files`:

| Service            | What it does                                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `systemd-networkd` | Gets the guest address from QEMU user-mode networking by DHCP (`10.0.2.15`, gateway `10.0.2.2`, DNS `10.0.2.3`)                                                      |
| `nftables`         | Refuses new connections to `10.0.2.2`, which leads to the host's loopback interface                                                                                  |
| `tinyproxy`        | The HTTP proxy that all of the browser's traffic goes through, on `127.0.0.1:8119`. See [Proxy](proxy.md#linux)                                                      |
| `seatd`            | Opens the GPU and the input devices for labwc, so labwc needs no root                                                                                                |
| `display`          | [labwc](https://labwc.github.io), a Wayland compositor, on the VM's virtual GPU, which QEMU shows over VNC. It runs as the `browser` user. See [Display](display.md) |
| `chromium`         | The distro's Chromium, or Google Chrome, on that display, as the unprivileged `browser` user, with CDP on `127.0.0.1:9221`                                           |
| `chromium-start`   | A timer that starts `chromium` when the host sets the clock, after a VM starts from the snapshot                                                                     |
| `guest-ready`      | Writes `remotebrowser: guest ready` to the console once the others are up, so the host can save the snapshot                                                         |
| `cdp-proxy`        | Exposes CDP on port `9222` of the guest address, which is where QEMU forwards the host port                                                                          |

### Browser

The browser has a display rather than running headless. It reads its flags from `/etc/remotebrowser/browser.env`, which points it at tinyproxy. The VM has no GPU, so WebGL is off, unless the host enables it at launch. Then the app writes `/etc/drirc`, so the GPU blocklist lets WebGL through, and the browser renders WebGL on the CPU. WebGPU is not available.

Each image has a pool of extra Linux fonts (Roboto, Open Sans, Lato and others) on top of the base set (Liberation, DejaVu, Noto, CJK, emoji), and hides the whole pool by default with `/etc/fonts/conf.d/98-remotebrowser-pool.conf`, so a browser sees only the base set. If the launch sets `fonts`, a comma-separated list of font names, the app writes `/etc/fonts/conf.d/99-remotebrowser.conf` before the browser first starts. A list of only `-Name` removals shows every extra font except those; a list with at least one plain name shows only those, minus the removals. Names outside the pool are ignored, so a list of only removals that match nothing in the pool leaves all extra fonts visible. Families that share font files go together: naming or removing one can affect its group (for example Roboto and Roboto Condensed). The file lives in the guest, so the set stays the same across suspend and resume. It has no effect on an image built before the pool was added.

Each image has every browser that it offers, and the snapshot runs none of them, so one snapshot serves them all. At launch, before it sets the clock, the app writes the binary of the browser that was picked into `/etc/remotebrowser/app.env`, and `/usr/local/bin/browser` runs it, else Chromium. The browser does not start without `nftables` and `tinyproxy`.

When a browser's VM is suspended, the app saves the VM's memory and devices to `suspended.state` in its dir, stops QEMU, and compresses the file with [zstd](https://facebook.github.io/zstd/) to `suspended.state.zst`. The disk overlay stays next to it. The state is much bigger than the snapshot's, because the snapshot is saved before any browser runs. The table below shows one example, with Debian 13 and the default `VM_MEMORY` of `4G`: a new VM with the browser on `about:blank`, and the same after it loads one Wikipedia page. The state grows as the browser uses more memory, up to `VM_MEMORY` before compression.

|            | Blank  | Wikipedia |
| ---------- | ------ | --------- |
| Raw state  | 889 MB | 1006 MB   |
| Compressed | 222 MB | 242 MB    |
| Ratio      | 4.0:1  | 4.2:1     |

### Isolation

- The browser runs as an unprivileged user, so its own sandbox stays on.
- The QEMU guest agent accepts only the commands that set the clock and write the files that the host sets, such as the proxy and the screen size.
- `nftables` blocks `10.0.2.2`, so a browser cannot reach services on the host's loopback, such as the app or its database.

### Check a VM

`vm/scripts/run.js debian-13` starts a VM from the snapshot, with a root shell on your terminal (see [Manual test](sandboxing.md#manual-test)). There, look at the services:

```bash
systemctl status chromium cdp-proxy tinyproxy nftables
journalctl -u chromium
```
