# Cline

[Cline](https://cline.bot) can use Remote Browser through a skill. The skill tells Cline to launch a browser with the [CLI](cli.md), drive it, and terminate or suspend it when the task is done.

![Cline with Remote Browser](cline.svg){: style="max-width: 100%; height: auto" }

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
mkdir -p ~/.cline/skills/remote-browser
curl -fsSL https://remotebrowser.ai/skills/remote-browser/SKILL.md -o ~/.cline/skills/remote-browser/SKILL.md
```

## Use

Ask Cline for a task in the remote browser:

```bash
cline --act "Open example.com in the remote browser and tell me the page title."
```

With `--act`, Cline prints its full answer. Without it, Cline ends with a short summary that can cut the answer off.

Cline finds the skill by itself. A browser keeps running until it is suspended or terminated, so the skill tells Cline to do one of them at the end. To continue later, ask Cline to suspend the browser and keep its ID; a new Cline session can resume it, with its pages, cookies and logins.

To see the browsers that are still running:

```bash
remotebrowser list
```
