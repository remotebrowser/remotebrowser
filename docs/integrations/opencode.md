# OpenCode

[OpenCode](https://opencode.ai) can use Remote Browser through a skill. The skill tells OpenCode to launch a browser with the [CLI](../cli.md), drive it with [Playwright](https://playwright.dev) from Node.js or Python, and terminate or suspend it when the task is done.

![OpenCode with Remote Browser](opencode.svg){: style="max-width: 100%; height: auto" }

## Set up

Install the [CLI](../cli.md):

```bash
curl -fsSL https://remotebrowser.ai/install.sh | bash
```

Log in to your server. This prints a URL and a code. Open the URL, check that it shows the same code, then approve it:

```bash
remotebrowser login <URL>
```

Add the skill:

```bash
mkdir -p ~/.config/opencode/skills/remote-browser
curl -fsSL https://remotebrowser.ai/skills/remote-browser/SKILL.md -o ~/.config/opencode/skills/remote-browser/SKILL.md
```

## Use

Start OpenCode:

```bash
opencode
```

Then ask for a task in the remote browser, such as:

```text
Open example.com in the remote browser and tell me the page title.
```

OpenCode finds the skill by itself. A browser keeps running until it is suspended or terminated, so the skill tells OpenCode to do one of them at the end. To continue later, ask OpenCode to suspend the browser and keep its ID; a new OpenCode session can resume it, with its pages, cookies and logins.

To see the browsers that are still running:

```bash
remotebrowser list
```
