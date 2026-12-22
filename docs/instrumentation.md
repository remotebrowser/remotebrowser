# Instrumentation

## OpenTelemetry

The app exports logs and traces using [OpenTelemetry](https://opentelemetry.io) Protocol only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Without it, the app runs normally and needs no extra setup.

For local testing, use [otel-gui](https://github.com/metafab/otel-gui). It is a lightweight OpenTelemetry trace viewer that needs no configuration.

If the OTLP backend needs authentication, set `OTEL_EXPORTER_OTLP_HEADERS`. This is a comma-separated list of `name=value` pairs. Percent-encode any value that contains special characters. Here is an example with a [Logfire](https://logfire.pydantic.dev) write token:

```
OTEL_EXPORTER_OTLP_ENDPOINT=https://logfire-api.pydantic.dev
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <logfire-write-token>
```

To change the service name, set `OTEL_SERVICE_NAME` (default: `remotebrowser`).

## Browser activities

Each browser VM writes what its tabs do, e.g. each navigation and its HTTP status, to `cdp.log` in its dir (see [VM](vm.md#trace)). The app sends these events to its own log too, so they go wherever the rest of it goes: stdout, journald or syslog, and OpenTelemetry.

Each event is sent as the browser saw it. URLs often hold secrets in their query strings, such as sign-in tokens, and a `data:` URL holds a whole page. All of this reaches your log backend, and everyone who can read it, so trust where the logs go.

Each event is one log entry with the message `BROWSER activity`, and these attributes:

- `event.domain`: always `cdp`
- `rb.browser_id`: the browser
- `rb.cdp_event`: what happened, e.g. `navigation` (see [VM](vm.md#trace) for all of them)
- `rb.cdp_time`: when it happened in the guest
- `rb.cdp_tab`: the CDP target id of the tab
- `rb.cdp_url`: the URL of the tab
- `rb.cdp_status`: the HTTP status for `navigation` and `redirect`
- `rb.cdp_from` and `rb.cdp_to`: the URLs of a `redirect`
- `rb.cdp_frame`: `main` or `iframe`, for `navigation-failed`
- `rb.cdp_error`: the network error of `navigation-failed`
- `rb.cdp_code`: the exit code of the renderer for `tab-crashed`

A `tab-crashed` or `navigation-failed` event is a warning, and the rest are info.

A `net-usage` event comes every few seconds while the VM uses the network, so it does not go to the log. The app keeps it as [network usage](vm.md#network-usage) instead.

The app reads each `cdp.log` every 2 seconds, and keeps how far it got in `cdp.log.offset` next to it, so an app restart sends each event once. It also reads the rest of the file before it removes a terminated browser, and when it shuts down.

## Client address

Behind a reverse proxy, the socket peer is the proxy, not the user. This applies to any proxy that sets [`X-Forwarded-For`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Forwarded-For), such as [nginx](https://nginx.org), a cloud load balancer, or a platform router. Set `TRUSTED_PROXY_HOPS` to the number of proxies in front of the app, so that logs and traces record the real client address.

For example, a single proxy in front of the app needs `TRUSTED_PROXY_HOPS=1`. This is the case on [Dokku](https://dokku.com), which puts nginx in front of each app.

A [CDN](https://developer.mozilla.org/en-US/docs/Glossary/CDN) in front of that proxy adds one more hop, so the value becomes `2`. This works only if the inner proxy appends to `X-Forwarded-For` instead of replacing it.

A client can send any `X-Forwarded-For` header it wants ([IP spoofing via HTTP headers](https://community.owasp.org/pages/attacks/ip_spoofing_via_http_headers)), so the app does not simply take the leftmost entry. Each proxy appends the address it saw. The app walks back from the right through exactly `TRUSTED_PROXY_HOPS` entries, so any forged entries on the left are ignored. The app also ignores the header when the socket peer is a public address, because then the request did not come through your proxy. Do not set this value higher than the real number of proxies: each extra hop lets a client choose the address that gets logged.
