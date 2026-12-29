# Coding assistants

A coding assistant can use Remote Browser through a **skill**. A skill is one Markdown file, `SKILL.md`, that you install once. It tells the assistant how to get a browser and drive it, so you can ask for a browser task in plain words.

With the skill, the assistant:

1. Launches a browser, or resumes one, with the [CLI](../../cli.md).
2. Writes a [Playwright](https://playwright.dev) script, in Node.js or in Python, whichever is installed.
3. Runs the script, which connects to the browser over [CDP](../../api.md#connect-over-cdp).

![A coding assistant reads the skill. It runs the remotebrowser CLI, which calls the REST API to manage the Remote Browser. It also writes and runs a Playwright script, in Node.js or Python, which drives the Remote Browser over CDP.](coding-assistants.svg#only-light){: style="width: 720px; max-width: 100%; height: auto" }
![A coding assistant reads the skill. It runs the remotebrowser CLI, which calls the REST API to manage the Remote Browser. It also writes and runs a Playwright script, in Node.js or Python, which drives the Remote Browser over CDP.](coding-assistants-dark.svg#only-dark){: style="width: 720px; max-width: 100%; height: auto" }

The browser runs in [its own VM](../../isolation.md), not on your machine, so the script needs no local browser. A suspended browser keeps its pages, cookies, and logins, so a later session can resume it and continue.

Each assistant installs the skill in a different place. See the page for yours:

- [Antigravity](../antigravity.md)
- [Claude Code](../claude-code.md)
- [Cline](../cline.md)
- [Codex](../codex.md)
- [Grok Build (formerly Cursor)](../grok-build.md)
- [OpenCode](../opencode.md)
- [Pi Roam](../pi-roam.md)
