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
| `tinyproxy`        | The HTTP proxy that all of the browser's traffic goes through, on `127.0.0.1:8119`. See [Proxy](vm-proxy.md#linux)                                                   |
| `seatd`            | Opens the GPU and the input devices for labwc, so labwc needs no root                                                                                                |
| `display`          | [labwc](https://labwc.github.io), a Wayland compositor, on the VM's virtual GPU, which QEMU shows over VNC. It runs as the `browser` user. See [Display](display.md) |
| `chromium`         | The distro's Chromium, or Google Chrome, on that display, as the unprivileged `browser` user, with CDP on `127.0.0.1:9221`                                           |
| `chromium-start`   | A timer that starts `chromium` when the host sets the clock, after a VM starts from the snapshot                                                                     |
| `guest-ready`      | Writes `remotebrowser: guest ready` to the console once the others are up, so the host can save the snapshot                                                         |
| `cdp-proxy`        | Exposes CDP on port `9222` of the guest address, which is where QEMU forwards the host port                                                                          |
| `cdp-trace`        | Writes what the browser's tabs do, e.g. each navigation and its HTTP status, to a serial port that the host saves as `cdp.log`. See [below](#trace)                  |
| `net-usage`        | Copies the byte counters of the VM's internet traffic from nftables for `cdp-trace`, which reports them. See [Network usage](#network-usage)                         |

### Browser

The browser has a display rather than running headless. It reads its flags from `/etc/remotebrowser/browser.env`, which points it at tinyproxy. The VM has no GPU, so WebGL is off, unless the host enables it at launch. Then the app writes `/etc/drirc`, so the GPU blocklist lets WebGL through, and the browser renders WebGL on the CPU. WebGPU is not available.

Each image has extra Linux fonts (Roboto, Lato, FreeMono and others) on top of the base set, and all are visible. If the launch sets `fonts` with `-Name` items, the app writes a fontconfig `rejectfont` file, `/etc/fonts/conf.d/99-remotebrowser.conf`, before the browser first starts, so the hidden fonts stay hidden across suspend and resume.

Each image has every browser that it offers, and the snapshot runs none of them, so one snapshot serves them all. At launch, before it sets the clock, the app writes the binary of the browser that was picked into `/etc/remotebrowser/app.env`, and `/usr/local/bin/browser` runs it, else Chromium. The browser does not start without `nftables` and `tinyproxy`.

When a browser's VM is suspended, the app saves the VM's memory and devices to `suspended.state` in its dir, stops QEMU, and compresses the file with [zstd](https://facebook.github.io/zstd/) to `suspended.state.zst`. The disk overlay stays next to it. The state is much bigger than the snapshot's, because the snapshot is saved before any browser runs. The table below shows one example, with Debian 13 and the default `VM_MEMORY` of `4G`: a new VM with the browser on `about:blank`, and the same after it loads one Wikipedia page. The state grows as the browser uses more memory, up to `VM_MEMORY` before compression.

|            | Blank  | Wikipedia |
| ---------- | ------ | --------- |
| Raw state  | 889 MB | 1006 MB   |
| Compressed | 222 MB | 242 MB    |
| Ratio      | 4.0:1  | 4.2:1     |

### Browser update

The app can update the browser of a suspended VM, so far only on Debian 13. The host downloads each new version once, for all VMs, and the VMs never download it themselves.

The app looks for a new Chromium and Google Chrome when it starts, and then once a day, or after an hour if that failed. It downloads a new version to `packages` in the data directory, and checks its hashes. It does this only when it has a snapshot of an OS that can update its browser.

So the app already knows the newest version when a [suspend request](api.md#suspend-a-browser) allows an update. If the browser is idle and older, the app updates it after the suspend, on a copy in `updates/<id>` in the data directory:

1. It copies the suspended VM, and resumes the copy with no network, so no site can change its cookies.
2. It sends the packages into the copy through the guest agent, so the VM needs no access to the host.
3. The guest updates the browser, as below.
4. It pauses the copy, turns its network on for the next resume, and suspends it when no other suspend waits. The copy then replaces the disk and memory of the original.

If the update fails, the app drops the copy, and the original stays as it was. It does the same when someone resumes the browser meanwhile. Updates run one at a time, and a VM started from an older image has no updates.

The app sends only the packages of the browser. If a new version needs a library that the VM does not have, the update fails, and the VM keeps its browser.

In the guest, when the host writes `/etc/remotebrowser/browser-update`, `browser-update` updates the browser that the VM runs, Chromium or Google Chrome, with `apt`:

1. It rejects internet traffic, so the pages fail at once instead of waiting for the network.
2. It makes a local package source of the files from the host. `apt` checks the signature of Debian or Google, as the host checks only the hashes.
3. It closes the browser over CDP, so the browser saves its cookies first. If that fails, so does the update.
4. It installs the update, and starts the browser with its last session, which keeps the tabs and session cookies. The pages load again, and the tabs get new CDP target ids.

It ends with `remotebrowser: browser update finished: success` on the serial console, or another systemd service result, such as `exit-code`. A failed update may leave the browser closed, which is one more reason for the copy.

### Trace

`cdp-trace` follows the browser over CDP and writes a line for what its tabs do to its own serial port, `/dev/virtio-ports/org.remotebrowser.cdp.0`. QEMU appends it to `machines/<id>/cdp.log` in the data directory, so the host can see these events with no CDP connection of its own:

```
{"event":"tab-opened","time":"2026-11-06T00:02:38.217Z","tab":"64D1999AF12C1329DB7520204823CBD9","url":"http://example.com/"}
{"event":"redirect","time":"2026-11-06T00:02:38.227Z","tab":"64D1999AF12C1329DB7520204823CBD9","status":307,"from":"http://example.com/","to":"https://example.com/"}
{"event":"navigation","time":"2026-11-06T00:02:38.327Z","tab":"64D1999AF12C1329DB7520204823CBD9","status":200,"url":"https://example.com/"}
{"event":"url-changed","time":"2026-11-06T00:02:41.241Z","tab":"64D1999AF12C1329DB7520204823CBD9","url":"https://example.com/spa/page"}
{"event":"tab-crashed","time":"2026-11-06T00:02:48.303Z","tab":"64D1999AF12C1329DB7520204823CBD9","status":"crashed","code":132}
{"event":"navigation-failed","time":"2026-11-05T19:17:28.137Z","tab":"1EE445F1C72D982DC09E29CB46A1CFB3","frame":"main","error":"net::ERR_TUNNEL_CONNECTION_FAILED","url":"https://nonexistent.invalid/"}
{"event":"tab-closed","time":"2026-11-05T19:17:33.057Z","tab":"1EE445F1C72D982DC09E29CB46A1CFB3"}
```

Each line is one event as a JSON object, in [JSON Lines](https://jsonlines.org), which tools such as jq, Grafana Loki, and lnav read as is: `event`, `time` in UTC, then more keys. `tab` is the CDP target id of the tab. The events:

- `tab-opened` and `tab-closed`: a tab, or a popup, opens or closes.
- `navigation`: the response to the main frame of a tab, with its HTTP status.
- `redirect`: a redirect of the main frame, before its `navigation`.
- `navigation-failed`: a document of a tab, or of one of its frames, that got no response, e.g. after a DNS, proxy, or TLS error.
- `url-changed`: the URL changes with no new document, e.g. with `history.pushState` or a link to a `#` fragment, as in single-page apps.
- `tab-crashed`: the tab's renderer is gone, e.g. out of memory. The tab stays open, with nothing in it.
- `connected` and `disconnected`: the trace starts or stops following the browser, e.g. when it restarts.
- `recording-started` and `recording-stopped`: the screencast of the tabs starts or stops, as the host turns recording on or off. The frames go to another port, `screencast.rec`.
- `net-usage`: the bytes that the VM has received (`rx`) and sent (`tx`) on the internet since it started, e.g. `"rx":182341,"tx":40211`. See [Network usage](#network-usage).

The strings keep the escapes of the JSON that the browser sends. A string longer than 1024 bytes is cut, never inside an escape or a character, and the line lists it, e.g. `"truncated":["url"]`, or `"truncated":["from","to"]`. `parseCdpLog` in `src/vm/cdp.js` reads the file into objects such as `{event: 'navigation', time, tab, status: 200, url}`. It skips a last line with no newline, which the guest may still be writing. The app sends the events to its own log too, see [Instrumentation](instrumentation.md#browser-activities).

The program is in C, as the guest has no runtime for a script. Each Dockerfile builds it from `vm/linux/src/cdp-trace.c`. `chromium` starts it, and it connects again when the browser restarts.

A browser started before the app had this serial port has no `cdp.log`. A saved state loads only into the same devices, so each VM keeps the devices that it started with, which its `machine.json` records as `version`, and a VM suspended before an app update still resumes.

### Network usage

The app keeps how many bytes each browser receives and sends on the internet, per minute, for the **Network usage** page of each workspace, and later for quotas and billing.

The guest kernel counts them, as the browser could not change the counts there. In `/etc/nftables.conf`, two nftables counters, `net_rx` and `net_tx`, count every IP packet on `eth0`, except those to or from `10.0.2.2`, which is the host. That leaves out the app's own CDP connections, which can be large, e.g. with screenshots. All of the browser's traffic is counted: its pages through tinyproxy, to an upstream proxy too, and DNS. The counts are of IP packets, so they include the TCP and TLS overhead, which is close to what QEMU sends and receives for the VM on the host.

1. `net-usage` writes the two counters to `/run/net-usage/bytes` every 5 seconds. It runs as root, as reading them needs `CAP_NET_ADMIN`.
2. `cdp-trace` reads that file each second, and writes a `net-usage` event to `cdp.log` when it changed, so an idle VM adds no lines.
3. The app reads `cdp.log` (see [Instrumentation](instrumentation.md#browser-activities)). Each event has the running totals, and the app adds what is new since the last one to the minute of the event, in the `browser_network_usage` table. It keeps the last totals of each browser in `browser_instances`, so an event that is read twice, or lost, changes nothing. It does not send these events to its log, as there are so many.

The counters are in the VM's memory, so they keep counting across a suspend and resume. They start from the snapshot, which used next to nothing. The VM never reboots: a reboot ends it. The usage of up to the last 5 seconds before a browser is terminated is lost.

The rows of `browser_network_usage` have no foreign key to the browser, so they stay after the browser is deleted. Deleting the workspace deletes them.

A VM started from an image before this has no `net-usage` events, and shows no usage.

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
