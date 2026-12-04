---
name: remote-browser
description: Open, read and use web pages in a Remote Browser, a real Chrome that runs in its own virtual machine and keeps its state (cookies, logins, carts) across suspend and resume. Use it whenever a task needs a web browser.
---

# Remote Browser

Use the `remotebrowser` CLI to launch and manage browsers. Check that it is logged in with `remotebrowser list`. If it is not, ask the user to run `remotebrowser login <server URL>` and stop.

## 1. Get a browser

Launch a new one. `--wait` returns once it runs:

```bash
ID=$(remotebrowser create --browser chrome --wait)
```

To continue earlier work, resume the browser the user names instead. Its pages, cookies and logins are still there. Check that it runs before you connect:

```bash
remotebrowser resume $ID
remotebrowser get $ID
```

## 2. Drive it

The CDP endpoint needs the login token in the `Authorization` header.

If `agent-browser` is installed, use it. After `connect`, later commands use the same browser:

```bash
agent-browser connect "$(remotebrowser connect $ID)" --cdp-headers "{\"Authorization\":\"Bearer $(remotebrowser token)\"}"
agent-browser open https://example.com
agent-browser snapshot -i
agent-browser get title
```

Run `agent-browser --help` for more commands.

Otherwise, use Playwright (`playwright-core` is enough, as the browser is remote). Reuse the open page, so that the browser's state stays in one place. Save this as `task.mjs`:

```js
import { chromium } from 'playwright-core';
const [cdpUrl, token] = process.argv.slice(2);
const browser = await chromium.connectOverCDP(cdpUrl, { headers: { Authorization: `Bearer ${token}` } });
const context = browser.contexts()[0];
const page = context.pages()[0] ?? (await context.newPage());
await page.goto('https://example.com');
console.log(await page.title());
await browser.close();
```

```bash
node task.mjs "$(remotebrowser connect $ID)" "$(remotebrowser token)"
```

## 3. Ask the user when you must

Never guess a one-time code (OTP), a password, or a payment detail. Ask the user, then wait for the answer. Before you buy, pay, send or delete something, ask the user to confirm.

## 4. Finish

A browser keeps running until it is suspended or terminated. When you are done, also when a step failed, do one of these:

- If the user may continue later, suspend it, and tell the user its ID:

  ```bash
  remotebrowser suspend $ID
  ```

- Otherwise, terminate it:

  ```bash
  remotebrowser delete $ID
  ```

With `agent-browser`, run `agent-browser close` first to detach.
