# Claude Code

[Claude Code](https://claude.com/product/claude-code) can use Remote Browser through a skill. The skill tells Claude Code to launch a browser with the [CLI](../cli.md), drive it with [Playwright](https://playwright.dev) from Node.js or Python, and terminate or suspend it when the task is done.

![Claude Code with Remote Browser](claude-code.svg){: style="max-width: 100%; height: auto" }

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
mkdir -p ~/.claude/skills/remote-browser
curl -fsSL https://remotebrowser.ai/skills/remote-browser/SKILL.md -o ~/.claude/skills/remote-browser/SKILL.md
```

## Use

Ask Claude Code for a task in the remote browser:

```bash
claude "Open example.com in the remote browser and tell me the page title."
```

Claude Code may ask you to approve the commands that the skill runs.

Claude Code finds the skill by itself. A browser keeps running until it is suspended or terminated, so the skill tells Claude Code to do one of them at the end. To continue later, ask Claude Code to suspend the browser and keep its ID; a new Claude Code session can resume it, with its pages, cookies and logins.

To see the browsers that are still running:

```bash
remotebrowser list
```
