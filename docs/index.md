---
hide:
  - title
---

Remote Browser is an [open-source](https://github.com/remotebrowser/remotebrowser) **browser fleet** for controlling web browsers. It is well suited to any autonomous, intelligent assistant.

Such assistants are gaining more and more human capabilities: they can search the web, consult a knowledge base, and even speak. Remote Browser adds the missing piece: it lets them drive [sandboxed](isolation.md) web browsers securely (through its [API](api.md), [SDKs](sdk.md), and [CLI](cli.md)), so they can work across dozens of web apps, just as a person would.

![An autonomous, intelligent assistant, where the harness works with the LLM, calls its tools: web search, knowledge base, coding environment, speech, computer use, physical body, and Remote Browser, which reaches many web apps.](remotebrowser.svg#only-light){: style="width: 400px; max-width: 100%; height: auto" }
![An autonomous, intelligent assistant, where the harness works with the LLM, calls its tools: web search, knowledge base, coding environment, speech, computer use, physical body, and Remote Browser, which reaches many web apps.](remotebrowser-dark.svg#only-dark){: style="width: 400px; max-width: 100%; height: auto" }

Remote Browser works with the common web automation tools ([Playwright](https://playwright.dev), [Puppeteer](https://pptr.dev), etc), with autonomous coding assistants ([Claude Code](https://claude.com/product/claude-code), [ChatGPT Codex](https://openai.com/codex), [Cursor](https://cursor.com), [Antigravity](https://antigravity.google), [OpenCode](https://opencode.ai), etc), and with the new generation of personal assistants ([OpenClaw](https://openclaw.ai), [Hermes](https://hermes-agent.nousresearch.com), [Pi](https://pi.dev), etc).

It's easy to [deploy](self-hosting.md) yourself. Give it a try!
