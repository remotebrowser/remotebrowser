# API

The REST API lets a program launch, list, query, suspend, resume, and terminate browsers, and drive them over [CDP](https://chromedevtools.github.io/devtools-protocol).

## API keys

Every call needs an API key, sent as a Bearer token:

```
Authorization: Bearer sk-rb-v1-...
```

To create a key, click **Generate a new API key** on the **API keys** page (`/api-keys`), or **New API key** on the dashboard. Give it a name and choose when it expires: in 1 hour, 1 day, 7 days, 30 days, or 90 days. The key is shown only once, so copy it right away. Remote Browser stores only a digest of the key, so it cannot show the key again.

A key belongs to the [workspace](workspaces.md) where it was created, and it can only reach the browsers in that workspace. It acts with the rights of the person who created it. If that person leaves the workspace, or is removed from it, their keys for that workspace are deleted.

The workspace's Admins and Owners can see every member's keys on the API keys page, and delete any of them, for example one that leaked. Anyone else sees only their own keys. Expired keys are deleted automatically.

Each person can have only so many valid API keys in a workspace. To make a new one beyond that, delete one first.

A call with a missing, wrong, or expired key gets HTTP 401.

## Launch a browser

`POST /api/v1/browsers` launches a new browser in the key's workspace and returns its `browser_id`. The browser is still starting when the call returns.

_Example_:

```bash
curl -X POST -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/v1/browsers
```

returns:

```json
{ "browser_id": "B5xqk2m", "status": "starting" }
```

### Launch settings

To choose how the browser is set up, send a JSON body. Every setting is optional, and a setting you leave out takes its default. These are the same choices as in the web UI's launch form. The exception is `fonts`: only the API has it.

| Setting             | Values                                                                             | Default                          |
| ------------------- | ---------------------------------------------------------------------------------- | -------------------------------- |
| `name`              | Text, 1 to 80 characters                                                           | A random name, like `calm-otter` |
| `description`       | Text, up to 140 characters                                                         | Empty                            |
| `tags`              | A list of up to 10 [tags](#tags)                                                   | `[]`                             |
| `os`                | `debian-13`, `ubuntu-26.04`, `fedora-44` (see [VM](vm.md))                         | `debian-13`                      |
| `browser`           | `chromium`, `chrome` (Google Chrome)                                               | `chromium`                       |
| `screen_resolution` | `full-hd` (1920×1080), `wuxga` (1920×1200), `qhd` (2560×1440), `4k` (3840×2160)    | `full-hd`                        |
| `screen_scale`      | `100`, `125`, `150`, `175`, `200` (percent, a number)                              | `150`                            |
| `webgl`             | `true` or `false`                                                                  | `true`                           |
| `fonts`             | A comma-separated list of `-Name` items that hide fonts, such as `-FreeMono,-Hack` | none                             |
| `proxy`             | A proxy URL, or `null` to connect directly                                         | `null`                           |

_Example_, with several settings:

```bash
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "qa-run",
    "description": "For QA testing",
    "os": "ubuntu-26.04",
    "browser": "chrome",
    "screen_resolution": "qhd",
    "screen_scale": 100
  }' \
  http://localhost:3000/api/v1/browsers
```

Notes on some settings:

- **`os`**: Case does not matter, and the dash may be left out. `ubuntu` and `fedora` are short for `ubuntu-26.04` and `fedora-44`.
- **`browser`**: Case does not matter. `google-chrome` is short for `chrome`.
- **`webgl`**: The VM has no GPU, so the browser draws WebGL on the CPU, with a software renderer (Mesa's llvmpipe). This is much slower than a real GPU. Set it to `false` if you do not need WebGL.
- **`fonts`**: Every extra Linux font (Roboto, Lato, FreeMono and others) is visible by default, on top of the base set. A comma-separated list hides fonts: `-FreeMono,-Hack` hides those two. Matching ignores case and the spaces around each name; items without `-` and empty items are ignored.
  The API sends HTTP 400 if any item of `fonts` has a control character (this includes tab and line feed), U+FFFE, U+FFFF or an unpaired surrogate.
- **`proxy`**: The browser's traffic goes through this proxy. The URL starts with `http://`, `socks4://`, or `socks5://`; see [Proxy](proxy.md) for what it may hold. The proxy is set before the browser starts, so even its first request takes that route. It is the only setting you can [change later](#configure-a-browser).

The other settings apply only when the browser starts, so they cannot be changed later.

### Errors

| Status | Why                                                                                                                                                        |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | The body is not a JSON object, a setting is unknown, or a value is not allowed. The error says which.                                                      |
| 429    | The workspace launched too many browsers in the last minute. The `Retry-After` header says how many seconds to wait. The same limit applies to the web UI. |
| 429    | The server is already starting as many browsers as it can. The `Retry-After` header says how many seconds to wait.                                         |
| 503    | Browsers cannot be launched yet, or the chosen `os` is not ready yet. Try again in a few minutes.                                                          |

## Terminate a browser

`DELETE /api/v1/browsers/{browser_id}` terminates the browser. If the browser does not exist, the server returns HTTP 404. Only the person who launched the browser, or a workspace Admin, may terminate it; anyone else gets HTTP 403.

_Example_: `curl -X DELETE -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/v1/browsers/B5xqk2m` returns:

```json
{ "browser_id": "B5xqk2m", "status": "terminated" }
```

## Query a browser

`GET /api/v1/browsers/{browser_id}` returns the browser's ID, status, description, OS, and creation time. If the browser does not exist, the server returns HTTP 404.

_Example_: `curl -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/v1/browsers/B5xqk2m` returns:

```json
{
  "browser_id": "B5xqk2m",
  "status": "running",
  "description": "For QA testing",
  "os": "debian-13",
  "creation_timestamp": 1793750400000,
  "tags": ["env:qa", "demo"]
}
```

The status is one of `starting`, `running`, `suspended`, `error`, or `terminated`. The description is the one given at launch, or an empty string. The OS is the full name of the one it was launched on, such as `debian-13` or `ubuntu-26.04`, even when the launch used a short name. The creation timestamp is the launch time, in milliseconds since the Unix epoch. It is `null` for a browser launched before the server kept it. The `tags` field is always there: it lists the tags set at launch, and is an empty list for a browser launched without tags.

## Suspend a browser

`POST /api/v1/browsers/{browser_id}/suspend` suspends a running browser: it saves the browser's state and stops it, so that it can be resumed later where it left off.

_Example_: `curl -X POST -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/v1/browsers/B5xqk2m/suspend` returns:

```json
{ "browser_id": "B5xqk2m", "status": "suspended" }
```

## Resume a browser

`POST /api/v1/browsers/{browser_id}/resume` resumes a suspended browser.

_Example_: `curl -X POST -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/v1/browsers/B5xqk2m/resume` returns:

```json
{ "browser_id": "B5xqk2m", "status": "running" }
```

For both calls, the same people may act as for terminating: the person who launched the browser, or a workspace Admin. A browser that is not in the right state (for example, resuming one that is already running) gets HTTP 409, with its `browser_id` and current `status`.

## Suspend or resume many browsers

Send `POST /api/v1/browsers/batch` with your API key and a JSON body:

```json
{ "action": "suspend", "browser_ids": ["Bxxxxxx", "Byyyyyy"] }
```

Use `suspend` to suspend running browsers or `resume` to resume suspended browsers. The request accepts 1 to 1,000 IDs. A missing or empty `browser_ids` list gets HTTP 400. The body limit is 16 KiB. A larger body gets HTTP 413 before the server checks the number of IDs. The browser creator and workspace Admins can change a browser. The server checks access when you submit the request. Work can begin for up to seven hours after submission. An item that reaches that limit before its VM call is skipped.

All `suspend` work, for every workspace, together suspends at most 3 browsers each minute, so 1,000 browsers take about 5.5 hours. `estimated_minutes` counts every open suspend in all batches, so it is a minimum. `resume` has no such limit. The response is `202 Accepted` with `batch_id`, `action`, `total`, `queued`, `skipped`, `rate_per_minute`, and `estimated_minutes`. For `resume`, the last two are `null`. Duplicate IDs count once. An unknown ID or an ID outside the workspace appears as skipped with reason `not_found`. A browser can also be skipped if you cannot change it, if its state does not match the action, or if another batch already has it queued.

Send `GET /api/v1/browsers/batch/:batchId` to check progress. It returns `batch_id`, `action`, `finished`, and `counts` for `queued`, `running`, `done`, `skipped`, and `failed`. The `browsers` array gives the `browser_id`, `status`, and `reason` for each browser. Progress remains available for seven days after the last item finishes.

## Configure a browser

`GET /api/v1/browsers/{browser_id}/config` returns the browser's settings, and `PATCH /api/v1/browsers/{browser_id}/config` changes them. A setting that the `PATCH` body leaves out stays as it is.

_Example_:

```bash
curl -X PATCH -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{ "proxy": "http://user:password@proxy.example.com:8080" }' \
  http://localhost:3000/api/v1/browsers/B5xqk2m/config
```

returns:

```json
{ "browser_id": "B5xqk2m", "proxy": "http://user:****@proxy.example.com:8080" }
```

The only setting for now is `proxy`, the upstream proxy that the browser's traffic goes through. The URL starts with `http://`, `socks4://`, or `socks5://`; see [Proxy](proxy.md) for what it may hold. Set it to `null` to connect directly again. The password is never shown back.

Changing the proxy ends the browser's open connections, so none of them keep the old route, and requests in flight at that moment fail. The call returns once the new proxy is in use.

Only a running browser can be configured; any other gets HTTP 409, with its `browser_id` and current `status`. The same people may configure a browser as may terminate it. A setting that is unknown, or a proxy URL that is not valid, gets HTTP 400.

## Tags

A tag is 1 to 32 characters: ASCII letters, digits, and `-`, `_`, `.`, `:`. It starts with a letter or digit, and it does not start with `status:`. A browser has up to 10 tags. The server changes capital letters to small ones and removes repeats. A tag with a space, or any other character, gets HTTP 400, and no browser is launched.

Set the tags when you launch the browser, with the `tags` setting. They cannot be changed later. `GET /api/v1/browsers/{browser_id}` returns them, and a suspended or terminated browser keeps them.

_Example_: `-d '{ "tags": ["env:qa", "demo"] }'` on `POST /api/v1/browsers`.

## Record a browser

`POST /api/v1/browsers/{browser_id}/recording/start` starts a video of each tab of a running browser, and `POST /api/v1/browsers/{browser_id}/recording/stop` stops it. A tab that opens while the browser records is recorded too.

_Example_: `curl -X POST -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/v1/browsers/B5xqk2m/recording/start` returns:

```json
{ "browser_id": "B5xqk2m", "recording": true }
```

`GET /api/v1/browsers/{browser_id}/recordings` lists the tabs that have video, by their CDP target ID, with how long the video is in seconds:

```json
{
  "browser_id": "B5xqk2m",
  "recordings": [{ "tab_id": "64D1999AF12C1329DB7520204823CBD9", "seconds": 180.5, "bytes": 1843200 }]
}
```

`GET /api/v1/browsers/{browser_id}/recordings/{tab_id}` returns the video of one tab as an MP4. Terminating the browser removes its videos, so download them before. While a browser records, its video is encoded about once a minute, so the last minute may not be in it yet.

A tab is recorded only while it shows: the browser draws no frames for a tab in the background. The same people may record a browser and download its videos as may terminate it. Only a running browser can start or stop recording; any other gets HTTP 409, with its `browser_id` and current `status`. A browser launched before the server could record gets HTTP 502.

## List all browsers

`GET /api/v1/browsers` returns the IDs of the starting and running browsers in the key's workspace.

_Example_: `curl -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/v1/browsers` returns:

```json
["B5xqk2m", "Babc234"]
```

Add `?tag=env:qa` to list only the browsers that have that [tag](#tags). Capital letters in the tag are changed to small ones. An empty value, such as `?tag=`, means no filter. A tag that is not valid, or `tag` used twice, gets HTTP 400. Other query keys are ignored.

## Connect over CDP

There are two ways to drive a browser over the [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol) (CDP). Use authenticated CDP whenever you can. Use temporary CDP only for tools that cannot send an `Authorization` header.

### Authenticated CDP

`GET /api/v1/browsers/{browser_id}/cdp` upgrades the connection to a WebSocket and tunnels a CDP session to the browser. Pass the API key as a Bearer token in the `Authorization` header of the upgrade request. This is the secure way to connect, because the key never appears in the URL. If the browser cannot be reached, the server accepts the WebSocket and then closes it with close code 4502.

An open session keeps checking its API key. If the key is deleted or expires, or its creator leaves the workspace, the server closes the session with close code 4401. This happens at once when the change is made on the same server, and otherwise within a minute.

_Example (Playwright with Node.js)_:

```js
import { chromium } from 'playwright';

const target = 'ws://localhost:3000/api/v1/browsers/B5xqk2m/cdp';
const browser = await chromium.connectOverCDP(target, {
  headers: { Authorization: `Bearer ${process.env.API_KEY}` }
});
const [context] = browser.contexts();
const page = await context.newPage();
await page.goto('https://example.com');
await browser.close();
```

### Temporary CDP

`POST /api/v1/browsers/{browser_id}/handles` creates a handle: a temporary CDP URL, `wss://<server>/cdp/handle/<handle>`, that needs no header. It is a less secure alternative to [authenticated CDP](#authenticated-cdp), for tools that cannot send the `Authorization` header.

!!! warning

    The secret is in the URL itself, so anyone who holds the URL can drive the browser, and a URL is easy to leak, for example in logs, shell history, or error messages. Keep both limits below as low as your tool allows.

For this reason, a handle is always limited in time and in usage count, and it stops working when either limit is reached. The body is optional and sets these limits:

- `ttl_seconds`: seconds until the handle expires, from 1 to 86400 (24 hours). The default is 7200 (2 hours).
- `usage_count`: how many connection attempts the handle allows, from 1 to 100. The default is 1, which makes the handle a one-time URL. Every attempt uses one, whether or not it succeeds in reaching the browser.

_Example_: `curl -X POST -H "Authorization: Bearer $API_KEY" -d '{"usage_count": 3}' http://localhost:3000/api/v1/browsers/B5xqk2m/handles` returns HTTP 201 with:

```json
{
  "handle_id": "h7kq2m9xpwa",
  "expires_timestamp": 1793836800000,
  "usage_count": 3,
  "cdp_url": "ws://localhost:3000/cdp/handle/H..."
}
```

The `cdp_url` is shown only in this response. The expiry is in milliseconds since the Unix epoch. Only a starting or running browser can get a new handle; any other gets HTTP 409, with its `browser_id` and current `status`. A browser can have many handles, but at most 16 that are still usable; past that, the call gets HTTP 429. A setting that is unknown or out of range gets HTTP 400.

A handle that is expired or has no uses left is rejected with HTTP 410 and deleted. Every attempt also checks the person who created the handle: if they have left the workspace, the attempt gets HTTP 403. A connection that is already open stays open until the browser stops or the creator leaves the workspace (close code 4401, as with the Bearer token above).

_Example (Playwright with Node.js)_:

```js
import { chromium } from 'playwright';

const response = await fetch('http://localhost:3000/api/v1/browsers/B5xqk2m/handles', {
  method: 'POST',
  headers: { Authorization: `Bearer ${process.env.API_KEY}` }
});
const { cdp_url } = await response.json();

const browser = await chromium.connectOverCDP(cdp_url);
const [context] = browser.contexts();
const page = await context.newPage();
await page.goto('https://example.com');
await browser.close();
```
