# Antigravity

[Antigravity](https://antigravity.google) can use Remote Browser through a skill, in the terminal and in the desktop app. The skill tells Antigravity to launch a browser with the [CLI](cli.md), drive it with [Playwright](https://playwright.dev) from Node.js or Python, and terminate or suspend it when the task is done.

<video src="antigravity.mp4" autoplay loop muted playsinline style="max-width: 100%; height: auto"></video>

## Set up

Install the [CLI](cli.md):

```bash
curl -fsSL https://remotebrowser.ai/install.sh | bash
```

Log in to your server. This prints a URL and a code. Open the URL, check that it shows the same code, then approve it:

```bash
remotebrowser login <URL>
```

Add the skill. The terminal and the desktop app both read it from this folder:

```bash
mkdir -p ~/.gemini/config/skills/remote-browser
curl -fsSL https://remotebrowser.ai/skills/remote-browser/SKILL.md -o ~/.gemini/config/skills/remote-browser/SKILL.md
```

## Use

### In the terminal

The terminal needs the Antigravity CLI, which is [installed separately](https://antigravity.google/download) from the desktop app. Sign in once by running `agy`, because a task run with `-p` uses the saved sign-in.

A task run with `-p` can't ask you for approval, so allow the commands that the skill runs. Save this as `~/.gemini/antigravity-cli/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "command(remotebrowser)",
      "command(npm)",
      "command(node)"
    ]
  }
}
```

Then ask Antigravity for a task in the remote browser:

```bash
agy -p "Open example.com in the remote browser and tell me the page title."
```

### In the desktop app

Ask the same thing in the Antigravity App. You can also type `/remote-browser` in the message box to use the skill explicitly.

### After the task

Antigravity finds the skill by itself. A browser keeps running until it is suspended or terminated, so the skill tells Antigravity to do one of them at the end. To continue later, ask Antigravity to suspend the browser and keep its ID; a new Antigravity session can resume it, with its pages, cookies and logins.

To see the browsers that are still running:

```bash
remotebrowser list
```
