# Examples

These examples launch a browser, drive it over [CDP](https://chromedevtools.github.io/devtools-protocol/), and then terminate it. A browser keeps running, and keeps using server resources, until it is terminated, so every example terminates it even when the work fails.

All the examples read two environment variables:

```bash
export REMOTEBROWSER_API_KEY=sk-rb-v1-...      # see API keys
export REMOTEBROWSER_URL=http://localhost:3000
```

To create a key, see [API keys](api.md#api-keys).

A new browser is still starting when the launch call returns. A CDP connection to it fails until it is running, so the examples wait for that first.

## Playwright with Node.js

Requires [Node.js](https://nodejs.org) 22 or later.

```bash
npm install @remotebrowser/sdk playwright
```

Save this as `example.mjs`:

```js
import RemoteBrowser from '@remotebrowser/sdk';
import { chromium } from 'playwright';

const client = new RemoteBrowser();
const { browser_id } = await client.browsers.create({ browser: 'chrome' });

try {
  let { status } = await client.browsers.retrieve(browser_id);
  while (status === 'starting') {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    ({ status } = await client.browsers.retrieve(browser_id));
  }
  if (status !== 'running') {
    throw new Error(`Browser ${browser_id} is ${status}`);
  }

  // The CDP endpoint takes the API key only from the Authorization header.
  const browser = await chromium.connectOverCDP(client.browsers.connectUrl(browser_id), {
    headers: client.authHeaders
  });
  const [context] = browser.contexts();
  const page = await context.newPage();
  await page.goto('https://example.com');
  console.log(await page.title());
  await browser.close();
} finally {
  await client.browsers.delete(browser_id);
}
```

Run it:

```bash
node example.mjs
```

`browser.close()` only ends the CDP connection. The remote browser keeps running until `client.browsers.delete` terminates it.

## Playwright with Python

Requires [Python](https://www.python.org) 3.11 or later.

```bash
pip install remotebrowser playwright
```

Playwright does not need to download its own browsers here, because it connects to the remote one.

Save this as `example.py`:

```python
import time

from playwright.sync_api import sync_playwright
from remotebrowser import RemoteBrowser

client = RemoteBrowser()
browser_id = client.browsers.create(browser="chrome")["browser_id"]

try:
    status = client.browsers.retrieve(browser_id)["status"]
    while status == "starting":
        time.sleep(1)
        status = client.browsers.retrieve(browser_id)["status"]
    if status != "running":
        raise RuntimeError(f"Browser {browser_id} is {status}")

    with sync_playwright() as p:
        # The CDP endpoint takes the API key only from the Authorization header.
        browser = p.chromium.connect_over_cdp(
            client.browsers.connect_url(browser_id),
            headers=client.auth_headers,
        )
        context = browser.contexts[0]
        page = context.new_page()
        page.goto("https://example.com")
        print(page.title())
        browser.close()
finally:
    client.browsers.delete(browser_id)
```

Run it:

```bash
python example.py
```

## Claude Code

[Claude Code](https://claude.com/product/claude-code) can drive a remote browser by running shell commands. The `remotebrowser` command from the [Node.js SDK](sdk.md#nodejs) reads the same environment variables as the examples above, so Claude Code and the Playwright script share one API key.

A wrapper script makes cleanup reliable. Claude Code may stop part way through a task, and a `trap` still terminates the browser. Save this as `with-browser.sh` and make it executable with `chmod +x with-browser.sh`:

```bash
#!/usr/bin/env bash
# Usage: ./with-browser.sh <command>...
# Launches a browser, runs the command with CDP_URL set, then terminates the browser.
set -euo pipefail

ID=$(npx -y @remotebrowser/sdk create --browser chrome --wait)
trap 'npx -y @remotebrowser/sdk delete "$ID" >/dev/null' EXIT

CDP_URL=$(npx -y @remotebrowser/sdk connect "$ID")
export CDP_URL
"$@"
```

Then save a script for Claude Code to edit, `task.mjs`:

```js
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP(process.env.CDP_URL, {
  headers: { Authorization: `Bearer ${process.env.REMOTEBROWSER_API_KEY}` }
});
try {
  const [context] = browser.contexts();
  const page = await context.newPage();
  await page.goto('https://example.com');
  console.log(await page.title());
} finally {
  await browser.close();
}
```

Install Playwright with `npm install playwright`, then start Claude Code in the same directory, with the environment variables set, and give it a task like this:

```text
Edit task.mjs so it opens https://news.ycombinator.com and prints the titles
of the top 5 stories. Run it with ./with-browser.sh node task.mjs.
Never launch a browser any other way, so that it is always terminated.
```

To check that nothing was left running, list the active browsers:

```bash
npx @remotebrowser/sdk list
```

The [`remotebrowser` CLI](cli.md) works too, but it signs in with `remotebrowser login` and does not show an API key. The Playwright script still needs a key for the CDP connection, so the SDK's command is simpler here.

## OpenClaw

There is no OpenClaw example yet. OpenClaw's [remote CDP setup](https://docs.openclaw.ai/tools/browser/remote) puts credentials in the URL, but Remote Browser accepts the API key only in the `Authorization` header.
