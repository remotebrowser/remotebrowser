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

| Tool            | What it does                                                                     |
| --------------- | -------------------------------------------------------------------------------- |
| `list_browsers` | Lists the starting and running browsers, with their status, description, and OS. |
| `get_browser`   | Returns one browser, by its `browser_id`, with the same fields.                  |

They return the same fields as [Query a browser](api.md#query-a-browser). A browser that does not exist, or a call with a wrong argument, gives a tool error that says what is wrong.
