# Personal assistants

A personal assistant can use Remote Browser through a **skill**. A skill is one Markdown file, `SKILL.md`, that you install once. It tells the assistant how to get a browser and drive it, so you can ask for a browser task in plain words.

With the skill, the assistant:

1. Launches a browser, or resumes one, with the [CLI](../../cli.md).
2. Writes a [Playwright](https://playwright.dev) script, in Node.js or in Python, whichever is installed.
3. Runs the script, which connects to the browser over [CDP](../../api.md#connect-over-cdp).

Instead of a script, the browser can also be driven with [agent-browser](../agent-browser.md), a browser CLI made for AI agents. It also connects over CDP, and each step is one shell command, with or without an assistant.

![A personal assistant reads the skill. It runs the remotebrowser CLI, which calls the REST API to manage the Remote Browser. It drives the Remote Browser over CDP, either with a Playwright script in Node.js or Python, or with agent-browser.](personal-assistants.svg#only-light){: style="width: 720px; max-width: 100%; height: auto" }
![A personal assistant reads the skill. It runs the remotebrowser CLI, which calls the REST API to manage the Remote Browser. It drives the Remote Browser over CDP, either with a Playwright script in Node.js or Python, or with agent-browser.](personal-assistants-dark.svg#only-dark){: style="width: 720px; max-width: 100%; height: auto" }

The browser runs in [its own VM](../../isolation.md), not on your machine, so nothing needs a local browser. A suspended browser keeps its pages, cookies, and logins, so a later session can resume it and continue.

See the page for each one:

- [Agent Browser](../agent-browser.md)
- [Hermes](../hermes.md)
- [Pi](../pi.md)
