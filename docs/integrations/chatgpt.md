# ChatGPT

[ChatGPT](https://chatgpt.com) can use Remote Browser as a custom plugin, over [MCP](../mcp.md). ChatGPT can launch, resume, and suspend browsers, and use their pages, with the tools listed in [MCP](../mcp.md).

The same plugin also works in the ChatGPT desktop and mobile apps. To use Remote Browser from the terminal, see [Codex](codex.md).

<video src="chatgpt.mp4" autoplay loop muted playsinline style="max-width: 100%; height: auto"></video>

## Set up

Remote Browser is [self-hosted](../self-hosting.md), so the plugin points to your own server. ChatGPT connects to it from OpenAI's cloud, not from your computer. So the server must be reachable from the public internet, over HTTPS, and `PUBLIC_ORIGIN` must be set to that address. A server on `localhost` or on a private network does not work.

Plus, Pro, Business, Enterprise, and Edu plans can add a custom plugin.

Add the plugin, in ChatGPT on the web:

1. Open [Plugins](https://chatgpt.com/plugins), select **Add**, then **Add custom MCP server**.
2. Name it `Remote Browser`.
3. Under **Connection**, enter `<URL>/mcp`, where `<URL>` is the server URL.
4. Keep **Authentication** set to **OAuth**. Remote Browser needs no key.
5. Select **I understand and want to continue**, then click **Create as a plugin**.
6. Click **Continue to Remote Browser**.

On a Business plan, only an admin or an owner can add the plugin. On Enterprise and Edu plans, a member with a custom role that has the **Create plugins with MCPs** permission can add it too. To share it with other members, an admin or an owner opens **Plugins** in the [Admin Console](https://admin.openai.com), selects **Manage Legacy Apps**, then **Drafts**, and clicks **Publish**. Other members then find it in **Settings > Plugins**.

ChatGPT then opens the Remote Browser sign-in page. Sign in, and check the assistant's name and where it sends you back. Click **Connect**. If you belong to several [workspaces](../workspaces.md), choose the one ChatGPT may use. ChatGPT stays connected for 30 days.

## Use

In a chat, ask for a task in Remote Browser:

```text
Open example.com in Remote Browser and tell me the page title.
```

Or type `@` in the message box, select the plugin, and then ask:

```text
@Remote Browser open example.com and tell me the page title.
```

ChatGPT can ask for your approval before it uses a tool that can change something. It can remember your answer for the rest of the chat. On Enterprise and Edu plans, an admin can turn off a tool for everyone: in the [Admin Console](https://admin.openai.com), open **Plugins**, select **Manage Legacy Apps**, then **Enabled**, and choose **Tool control** in the plugin's three-dot menu. For example, turn off `terminate_browser`, because it cannot be undone.

A browser keeps running until it is suspended or terminated. To continue later, ask ChatGPT to suspend the browser. In a new chat, ask ChatGPT to resume it, with its pages, cookies and logins.

## Stop

To sign ChatGPT out, open the plugin in **Settings > Plugins** and click **Disconnect** in its three-dot menu. On a Business, Enterprise, or Edu plan, an admin or an owner can disable the plugin for everyone in **Workspace settings**.

ChatGPT's login to Remote Browser stays valid until it expires. To end it at once, revoke it under Connected Clients on the workspace page. See [MCP](../mcp.md).
