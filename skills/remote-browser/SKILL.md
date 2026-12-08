---
name: remote-browser
description: Open, read and use web pages in a Remote Browser, a real Chrome that runs in its own virtual machine and keeps its state (cookies, logins, carts) across suspend and resume. Use it whenever a task needs a web browser.
---

# Remote Browser

Use the `remotebrowser` CLI to launch and manage browsers, and agent-browser or Playwright to drive them. Only stop to ask the user if a step fails.

## 1. Set up and log in

- If `remotebrowser` is not installed, install it by following the README of https://github.com/remotebrowser/cli.
- Run `remotebrowser status` to check the login. If the user is not logged in, run `remotebrowser login <server URL>` (ask the user for the URL if you do not know it). It prints a code and opens a web page: show the user the code, and wait until they approve it.

## 2. Get a browser

If the user names a browser ID, use that browser. Do not create a new one. If it is suspended, resume it; its pages, cookies and logins are still there:

```bash
remotebrowser resume $ID
remotebrowser get $ID
```

Otherwise, launch a new one. `--wait` returns once it runs:

```bash
ID=$(remotebrowser create --wait)
```

## 3. Drive it

`remotebrowser connect $ID` prints a short-lived CDP URL. Anyone who has it can drive the browser, so do not print it or save it: pass it straight to the tool. It works for one connection by default, so run `connect` again for each new connection.

### With agent-browser, if it is installed

If the `agent-browser` command is installed, use it. Its `connect` takes two connections, so ask for two. Later commands use the same browser:

```bash
agent-browser connect "$(remotebrowser connect $ID --uses 2)"
agent-browser open https://example.com
agent-browser snapshot -i
agent-browser get title
```

After `connect`, agent-browser prints `launched browser` and may warn that Chrome is out of date. Both are about the remote browser, not a local one: go on with it, and do not launch another browser or run `agent-browser install`.

Run `agent-browser --help` for more commands.

### Otherwise, with Playwright

Do not install agent-browser. Write a Playwright script instead.

Use Node.js if it is available. Install `playwright-core` in the current directory if it is not there yet. It needs no local browser download, as the browser is remote:

```bash
npm install playwright-core
```

Write a script that reuses the open page, so that the browser's state stays in one place. For example, `task.mjs`:

```js
import { chromium } from 'playwright-core';
const browser = await chromium.connectOverCDP(process.argv[2]);
const context = browser.contexts()[0];
const page = context.pages()[0] ?? (await context.newPage());
await page.goto('https://example.com');
console.log(await page.title());
await browser.close();
```

```bash
node task.mjs "$(remotebrowser connect $ID)"
```

Without Node.js, use Python: `pip install playwright` (do not run `playwright install`), and the same steps with `p.chromium.connect_over_cdp(url)` from `playwright.sync_api`.

`browser.close()` only disconnects the script. The remote browser keeps running.

## 4. Ask the user when you must

Never guess a one-time code (OTP), a password, or a payment detail. Ask the user, then wait for the answer. Before you buy, pay, send or delete something, ask the user to confirm.

## 5. Finish

A browser keeps running until it is suspended or terminated. When you are done, also when a step failed:

- If the user named the browser, leave it running: they are still using it.
- If the user may continue later, suspend it, and tell the user its ID:

  ```bash
  remotebrowser suspend $ID
  ```

- Otherwise, terminate it:

  ```bash
  remotebrowser delete $ID
  ```

With agent-browser, run `agent-browser close` first to detach. Then tell the user what you did, and the browser ID.
