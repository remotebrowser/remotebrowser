# Hermes

[Hermes](https://hermes-agent.nousresearch.com/) can use Remote Browser through a skill. The skill tells Hermes to launch a browser with the [CLI](cli.md), drive it, and terminate or suspend it when the task is done.

![Hermes with Remote Browser](hermes.svg){: style="max-width: 100%; height: auto" }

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
mkdir -p ~/.hermes/skills/remote-browser
curl -fsSL https://remotebrowser.ai/skills/remote-browser/SKILL.md -o ~/.hermes/skills/remote-browser/SKILL.md
```

To check that Hermes sees it, run `hermes skills list`.

## Use

Start a chat with the skill loaded:

```bash
hermes chat -s remote-browser
```

`-s remote-browser` loads the skill first. Without it, Hermes may use its own local browser instead.

Then ask for a task in the remote browser, such as:

```text
Open example.com in the remote browser and tell me the page title.
```

A browser keeps running until it is suspended or terminated, so the skill tells Hermes to do one of them at the end. To continue later, ask Hermes to suspend the browser and keep its ID; a new Hermes session can resume it, with its pages, cookies and logins.

To see the browsers that are still running:

```bash
remotebrowser list
```
