# Grok Build

[Grok Build](https://docs.grok.com/build/overview) (formerly Cursor) can use Remote Browser through a skill, in the terminal and in the desktop app. The skill tells Grok Build to launch a browser with the [CLI](../cli.md), drive it with [Playwright](https://playwright.dev) from Node.js or Python, and terminate or suspend it when the task is done.

![Grok Build with Remote Browser](grok-build.svg){: style="max-width: 100%; height: auto" }

## Set up

Install the [CLI](../cli.md):

```bash
curl -fsSL https://remotebrowser.ai/install.sh | bash
```

Log in to your server. This prints a URL and a code. Open the URL, check that it shows the same code, then approve it:

```bash
remotebrowser login <URL>
```

Add the skill. The terminal and the desktop app both read it from this folder:

```bash
mkdir -p ~/.grok/skills/remote-browser
curl -fsSL https://remotebrowser.ai/skills/remote-browser/SKILL.md -o ~/.grok/skills/remote-browser/SKILL.md
```

## Use

### In the terminal

Ask Grok Build for a task in the remote browser:

```bash
grok -p "Open example.com in the remote browser and tell me the page title."
```

### In the desktop app

Ask the same thing in Agent chat. You can also type `/` and pick `remote-browser` to attach the skill to your message.

![Grok Build desktop app with Remote Browser](grok-build-desktop.png){: style="width: 505px; max-width: 100%; height: auto; border: 1px solid darkgray" }

The skill stays on your machine. Cloud Agents and remote SSH sessions don't get it.

### After the task

Grok Build finds the skill by itself. A browser keeps running until it is suspended or terminated, so the skill tells Grok Build to do one of them at the end. To continue later, ask Grok Build to suspend the browser and keep its ID; a new Grok Build session can resume it, with its pages, cookies and logins.

To see the browsers that are still running:

```bash
remotebrowser list
```

## If you still use the Cursor CLI

The Cursor CLI (`cursor-agent` or `agent`) is the older version of the `grok` command. Switch to the Grok CLI, then follow the steps above:

```bash
cursor-agent update --channel grok
```
