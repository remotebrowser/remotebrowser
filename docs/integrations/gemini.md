# Gemini

[Gemini](https://gemini.google.com) can use Remote Browser as a custom app, over [MCP](../mcp.md). Gemini can launch, resume, and suspend browsers, and use their pages, with the tools listed in [MCP](../mcp.md).

The same custom app also works in the Gemini mobile app. To use Remote Browser with Google's coding assistant, see [Antigravity](antigravity.md).

<video src="gemini.mp4" autoplay loop muted playsinline style="max-width: 100%; height: auto"></video>

## Set up

Remote Browser is [self-hosted](../self-hosting.md), so the custom app points to your own server. Gemini connects to it from Google's cloud, not from your computer. So the server must be reachable from the public internet, over HTTPS, and `PUBLIC_ORIGIN` must be set to that address. A server on `localhost` or on a private network does not work.

Custom apps need a personal Google Account, and [History](https://myactivity.google.com/product/gemini) turned on. Work and school accounts cannot add one. Google offers custom apps only in English, to people in the US who are 18 or older.

Add the custom app, in Gemini on the web:

1. Open [Gemini](https://gemini.google.com), select **Customize** in the sidebar, then **Connectors**.
2. Click **+ Custom**.
3. Enter `<URL>/mcp`, where `<URL>` is the server URL, and click **Next**. Remote Browser needs no key, so leave **Additional settings** closed.
4. Select **I understand and accept the security and privacy risks**, then click **Connect**.
5. Click **Agree and continue** to link the server to your Google Account.

If you do not see **Customize**, open **Settings > Connected Apps** and add the server under **Custom apps**.

Gemini then opens the Remote Browser sign-in page. Sign in, and check the assistant's name, which is Google, and where it sends you back. Click **Connect**. If you belong to several [workspaces](../workspaces.md), choose the one Gemini may use.

Back in Gemini, name the custom app `Remote Browser` and click **Connect**. Gemini stays connected for 30 days.

## Use

In a chat, ask for a task in Remote Browser:

```text
Open example.com in Remote Browser and tell me the page title.
```

Or type `@` in the message box, select the custom app, and then ask:

```text
@Remote Browser open example.com and tell me the page title.
```

Gemini asks for your approval before it uses a tool. Choose **Allow once**, or **Always allow** to skip the question for that tool. You can change this later: open the custom app in **Customize > Connectors** and choose how often Gemini asks, for a group of tools or one tool. For example, keep `terminate_browser` on **Always ask**, because it cannot be undone.

A browser keeps running until it is suspended or terminated. To continue later, ask Gemini to suspend the browser. In a new chat, ask Gemini to resume it, with its pages, cookies and logins.

## Stop

To sign Gemini out, open the custom app in **Customize > Connectors** and click **Disconnect**.

Gemini's login to Remote Browser stays valid until it expires. To end it at once, revoke it under Connected Clients on the workspace page. See [MCP](../mcp.md).
