# Claude

[Claude](https://claude.ai) can use Remote Browser as a custom connector, over [MCP](../mcp.md). Claude can launch, resume, and suspend browsers, and use their pages, with the tools listed in [MCP](../mcp.md).

The same connector also works in the Claude desktop and mobile apps. To use Remote Browser from the terminal, see [Claude Code](claude-code.md).

<video src="claude-ai.mp4" autoplay loop muted playsinline style="max-width: 100%; height: auto"></video>

## Set up

Remote Browser is [self-hosted](../self-hosting.md), so the connector points to your own server. Claude connects to it from Anthropic's cloud, not from your computer. So the server must be reachable from the public internet, over HTTPS on port 443, and `PUBLIC_ORIGIN` must be set to that address. A server on `localhost` or on a private network does not work.

Free, Pro, Max, Ultra, Team, and Enterprise plans can add a custom connector. The Free plan allows only one.

Add the connector:

1. Open [Plugins](https://claude.ai/plugins), select **Add**, then **Add custom connector**.
2. Enter `<URL>/mcp`, where `<URL>` is the server URL, and click **Continue**.
3. Name it `My Remote Browser`. Keep the sign-in options that Claude marks **Detected**, and leave the OAuth client ID and secret empty. Remote Browser needs no key.
4. Click **Add**, then click **Connect** if the connector shows it.

!!! warning "Use a specific connector name"

    With a plain name such as "Remote Browser", Claude can get confused and run its own built-in cloud browser instead of your server. Use a more specific name, such as `My Remote Browser`, and ask for "my remote browser" in your prompt.

On a Team or Enterprise plan, an Owner adds the connector first, in **Organization settings > Connectors**: select **Add**, choose the custom option, and choose **Web** if Claude asks for the type. On Enterprise plans, a member with a custom role that can manage the organization's libraries can add it too. Other members then open [Plugins](https://claude.ai/plugins), find the one labeled as custom, and click **Connect**.

Claude then opens the Remote Browser sign-in page. Sign in, and check the assistant's name and where it sends you back. Click **Connect**. If you belong to several [workspaces](../workspaces.md), choose the one Claude may use. Claude stays connected for 30 days.

## Use

In a chat, click **+** in the message box, find the connector under **Connectors** (or **Plugins**), and turn it on. Then ask for a task in your remote browser:

```text
Open example.com in my remote browser and tell me the page title.
```

Claude can ask for your approval before it uses a tool. Choose **Allow once**, or **Always allow** to skip the question for that tool. You can change this later: open the connector in [Plugins](https://claude.ai/plugins) and set **Tool permissions** to **Always allow**, **Needs approval**, or **Blocked**, for a group of tools or one tool. For example, block `terminate_browser`, because it cannot be undone.

A browser keeps running until it is suspended or terminated. To continue later, ask Claude to suspend the browser. In a new chat, ask Claude to resume it, with its pages, cookies and logins.

## Stop

To stop Claude from using Remote Browser in one chat, turn the connector off in the **+** menu. To sign Claude out, open the connector in [Plugins](https://claude.ai/plugins) and click **Disconnect**, or use **Remove** in its three-dot menu to delete it. On a Team or Enterprise plan, an Owner removes the connector for everyone in **Organization settings > Connectors**.

Claude's login to Remote Browser stays valid until it expires. To end it at once, revoke it under Connected Clients on the workspace page. See [MCP](../mcp.md).
