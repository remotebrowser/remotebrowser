# Agent Browser

[agent-browser](https://github.com/vercel-labs/agent-browser) is a browser CLI made for AI agents. It can drive a Remote Browser over [CDP](../api.md#connect-over-cdp), so you can open pages, read them, click, and type from the shell, with or without an agent.

![agent-browser with Remote Browser](agent-browser.svg){: style="max-width: 100%; height: auto" }

## Set up

Install the [CLI](../cli.md):

```bash
curl -fsSL https://remotebrowser.ai/install.sh | bash
```

Log in to your server. This prints a URL and a code. Open the URL, check that it shows the same code, then approve it:

```bash
remotebrowser login <URL>
```

Install agent-browser:

```bash
npm install -g agent-browser
```

## Use

Launch a browser:

```bash
ID=$(remotebrowser create --wait)
```

Connect agent-browser to it. `remotebrowser connect` prints a short-lived URL that works for one connection by default, and agent-browser connects twice, so ask for two:

```bash
agent-browser connect "$(remotebrowser connect $ID --uses 2)"
```

Later commands use the same browser:

```bash
agent-browser open https://example.com
agent-browser get title
```

Run `agent-browser --help` for more commands.

When you are done, detach agent-browser. A browser keeps running until it is terminated, so terminate it too:

```bash
agent-browser close
remotebrowser delete $ID
```
