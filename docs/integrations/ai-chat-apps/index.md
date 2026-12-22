# AI chat apps

An AI chat app on the web can use Remote Browser through [MCP](../../mcp.md). You add your server to the app as a connector, and sign in to Remote Browser once. The app can then launch, resume, and suspend browsers, and use their pages, in a chat.

Remote Browser is [self-hosted](../../self-hosting.md), so the connector points to your own server. The chat app connects to it from the cloud of its maker, not from your computer. So the server must be reachable from the public internet, over HTTPS, and `PUBLIC_ORIGIN` must be set to that address. A server on `localhost` or on a private network does not work.

The browser runs in [its own VM](../../isolation.md), not on your machine. A suspended browser keeps its pages, cookies, and logins, so a later chat can resume it and continue.

To use Remote Browser from a terminal or a code editor instead, see [Coding assistants](../coding-assistants/index.md).

See the page for each one:

- [Claude](../claude-ai.md)
- [ChatGPT](../chatgpt.md)
- [Mistral](../mistral.md)
- [Gemini](../gemini.md)
