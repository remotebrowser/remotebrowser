# MCP

Remote Browser is also an [MCP](https://modelcontextprotocol.io) server, so an AI assistant can launch, manage, and use your browsers. The server is at `/mcp`, over Streamable HTTP.

![Claude Code signs in to Remote Browser over MCP](mcp.svg){: style="max-width: 100%; height: auto" }

## Connect an AI assistant

Add the server to the assistant, with no key. The assistant then opens your web browser to sign in. Check the assistant's name and where it sends you back, then click Connect. If you belong to several [workspaces](workspaces.md), choose the one the assistant may use. The assistant then stays connected for 30 days.

_Example (Claude Code)_:

```bash
claude mcp add --transport http remotebrowser <URL>/mcp
```

Here `<URL>` is the server URL. Then run `/mcp` in Claude Code and choose Authenticate. Other assistants that support MCP sign-in work the same way.

The workspace page lists each connected assistant under Connected Clients, marked `MCP`, next to the CLI logins. Revoke it there to disconnect it.

A request with a missing or expired login gets HTTP 401. A request sent by a web page on another site is refused with HTTP 403.

## Tools

| Tool                | What it does                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `list_browsers`     | Lists the starting and running browsers, with their status, description, and OS.          |
| `get_browser`       | Returns one browser, by its `browser_id`, with the same fields and its proxy.             |
| `launch_browser`    | Launches a browser, with the same settings as [Launch a browser](api.md#launch-settings). |
| `suspend_browser`   | Suspends a running browser.                                                               |
| `resume_browser`    | Resumes a suspended browser.                                                              |
| `configure_browser` | Changes the proxy of a running browser, or sets it to `null` to connect directly.         |
| `terminate_browser` | Terminates a browser. This cannot be undone, so the tool is marked as destructive.        |

`launch_browser` waits until the browser runs, up to a minute, so the assistant can use it right away. Set `wait` to `false` to return while it starts.

The tools above act with the same rights as the REST API: only the person who launched a browser, or a workspace Admin, may suspend, resume, configure, or terminate it. An error gives the same message as the REST API, plus the browser's status when it is in the wrong state, or when to try again when there are too many launches.

## Page tools

These tools let the assistant use the page open in a running browser. Each one takes the `browser_id` of the browser to use.

| Tool                    | What it does                                                         |
| ----------------------- | -------------------------------------------------------------------- |
| `browser_navigate`      | Opens a URL.                                                         |
| `browser_navigate_back` | Goes back to the previous page.                                      |
| `browser_snapshot`      | Returns the page as text, with a ref such as `e12` for each element. |
| `browser_find`          | Searches the page for text or a regular expression.                  |
| `browser_click`         | Clicks an element.                                                   |
| `browser_hover`         | Moves the pointer over an element.                                   |
| `browser_drag`          | Drags one element onto another.                                      |
| `browser_type`          | Types text into a field, and can press Enter to submit it.           |
| `browser_fill_form`     | Fills in several form fields at once.                                |
| `browser_select_option` | Chooses an option in a dropdown.                                     |
| `browser_press_key`     | Presses a key, such as `Enter` or `ArrowDown`.                       |
| `browser_wait_for`      | Waits for text to appear or disappear, or for some seconds.          |
| `browser_tabs`          | Lists, opens, selects, or closes tabs.                               |
| `browser_handle_dialog` | Accepts or dismisses an alert, confirm, or prompt dialog.            |

The server speaks the 2026-07-28 version of MCP, and the 2025 versions for older clients.
