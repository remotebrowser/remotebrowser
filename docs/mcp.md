# MCP

Remote Browser is also an [MCP](https://modelcontextprotocol.io) server, so an AI assistant can find and check your browsers. The server is at `/mcp`, over Streamable HTTP.

## Connect an AI assistant

The server needs an [API key](api.md#api-keys), sent as a Bearer token, just like the REST API. The assistant reaches the same browsers as the key: those of the key's workspace.

_Example (Claude Code)_:

```bash
claude mcp add --transport http remotebrowser http://localhost:3000/mcp \
  --header "Authorization: Bearer $API_KEY"
```

A request with a missing, wrong, or expired key gets HTTP 401. A request sent by a web page on another site is refused with HTTP 403.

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

The tools act with the same rights as the REST API: only the person who launched a browser, or a workspace Admin, may suspend, resume, configure, or terminate it. An error gives the same message as the REST API, plus the browser's status when it is in the wrong state, or when to try again when there are too many launches.

The server speaks the 2026-07-28 version of MCP, and the 2025 versions for older clients.
