# Mistral

[Mistral Vibe](https://chat.mistral.ai) (formerly Le Chat) can use Remote Browser as a custom connector, over [MCP](../mcp.md). Mistral Vibe can launch, resume, and suspend browsers, and use their pages, with the tools listed in [MCP](../mcp.md).

The same connector also works in the Mistral Vibe desktop app.

<video src="mistral.mp4" autoplay loop muted playsinline style="max-width: 100%; height: auto"></video>

## Set up

Remote Browser is [self-hosted](../self-hosting.md), so the connector points to your own server. Mistral Vibe connects to it from Mistral's cloud, not from your computer. So the server must be reachable from the public internet, over HTTPS, and `PUBLIC_ORIGIN` must be set to that address. A server on `localhost` or on a private network does not work.

Free, Pro, Team, and Enterprise plans can add a custom connector. Only an administrator can add it. On a personal plan, such as Free or Pro, that is you. From January 6, 2027, a private connector works only in the Mistral workspace it belongs to.

Add the connector, in Mistral Vibe on the web:

1. Open [Mistral Vibe](https://chat.mistral.ai) and select **Context > Connectors** in the sidebar.
2. Click **New connector**, then **Add custom connector**.
3. In **Server**, enter `<URL>/mcp`, where `<URL>` is the server URL.
4. In **Title**, enter `Remote Browser`.
5. Wait until **Authentication Method** shows **OAuth2.1**. Remote Browser needs no key, so leave **Advanced OAuth Settings** off.
6. Click **Add connector**.

Mistral Vibe then opens the Remote Browser sign-in page. Sign in, and check the assistant's name, which is `mistral-mcp-client`, and where it sends you back, which is `callback.mistral.ai`. Click **Connect**. If you belong to several [workspaces](../workspaces.md), choose the one Mistral Vibe may use. Mistral Vibe stays connected for 30 days.

## Use

In a chat, ask for a task in Remote Browser:

```text
Open example.com in Remote Browser and tell me the page title.
```

!!! warning "Name the connector in your prompt"

    Mistral Vibe has its own **Web search** tool, which can also open a URL. If you only ask it to open a page, Mistral Vibe can use that tool instead of your server. To avoid this, name the connector, or turn off **Web search** under **Tools**.

Mistral Vibe can ask for your approval before it uses a tool. Choose **Allow once**, **Allow for this chat**, or **Always allow** to skip the question for that tool, or **Reject**. You can change this later: select **Context > Connectors** in the sidebar, open the connector, and set each tool under **Tools**. The question mark asks first, and the check mark skips the question. **Terminate Browser** asks by default. Keep it that way, because it cannot be undone.

An organization admin can also turn off a tool for everyone in a Mistral workspace. In the [Admin Panel](https://admin.mistral.ai), open **Administration > Connectors**, select the connector, and choose **Restricted** in the **Permissions** tab. Then only the tools that the admin selects are available.

A browser keeps running until it is suspended or terminated. To continue later, ask Mistral Vibe to suspend the browser. In a new chat, ask Mistral Vibe to resume it, with its pages, cookies and logins.

## Stop

To sign Mistral Vibe out, select **Context > Connectors** in the sidebar, open the connector, and disconnect it under **Connections**. An organization admin can block the connector for everyone in a Mistral workspace: choose **Blocked** in the same **Permissions** tab.

Mistral Vibe's login to Remote Browser stays valid until it expires. To end it at once, revoke it under Connected Clients on the Remote Browser workspace page. See [MCP](../mcp.md).
