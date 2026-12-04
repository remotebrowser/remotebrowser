# Pi

[Pi](https://pi.dev) can use Remote Browser through a skill. The skill tells Pi to launch a browser with the [CLI](cli.md), drive it, and terminate or suspend it when the task is done.

![Pi with Remote Browser](pi.svg){: style="max-width: 100%; height: auto" }

## Set up

Install the [CLI](cli.md):

```bash
curl -fsSL https://remotebrowser.ai/install.sh | bash
```

Log in to your server. This prints a URL and a code. Open the URL, check that it shows the same code, then approve it:

```bash
remotebrowser login <URL>
```

Install [agent-browser](https://github.com/vercel-labs/agent-browser). The skill uses it to drive the page:

```bash
npm install -g agent-browser
```

Add the skill:

```bash
mkdir -p ~/.pi/agent/skills/remote-browser
curl -fsSL https://remotebrowser.ai/skills/remote-browser/SKILL.md -o ~/.pi/agent/skills/remote-browser/SKILL.md
```

## Use

Ask Pi for a task that needs a browser:

```bash
pi "Open example.com in a remote browser and tell me the page title."
```

Pi finds the skill by itself. A browser keeps running until it is suspended or terminated, so the skill tells Pi to do one of them at the end. To continue later, ask Pi to suspend the browser and keep its ID; a new Pi session can resume it, with its pages, cookies and logins.

To see the browsers that are still running:

```bash
remotebrowser list
```
