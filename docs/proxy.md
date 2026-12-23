# Proxy

Each browser can have its own **HTTP proxy**. Web sites then see the proxy's address, not the server's.

For example, a company runs Remote Browser in New York, but its internal system in Paris accepts connections only from the EU, for security, compliance, or governance reasons. A browser in New York can reach it through the proxy of an EU branch office.

![A globe with a route from New York to Paris, through a proxy in the EU. A browser in New York connects to the branch office proxy in the EU, which connects to the internal system in Paris.](proxy.svg#only-light){: style="width: 600px; max-width: 100%; height: auto" }
![A globe with a route from New York to Paris, through a proxy in the EU. A browser in New York connects to the branch office proxy in the EU, which connects to the internal system in Paris.](proxy-dark.svg#only-dark){: style="width: 600px; max-width: 100%; height: auto" }

Without a proxy, a browser connects to web sites directly, from the network of its server. Browsers on the same server can use different proxies, or none.

The proxy changes only the network route. The browser itself, with its cookies, downloads, and recordings, stays on the server in New York.

## Supported proxy types

Remote Browser supports HTTP and SOCKS proxies. The start of the proxy URL sets the type: `http://`, `socks4://`, or `socks5://`. An HTTP proxy is the most common choice, and it carries both HTTP and HTTPS sites.

The examples below use an HTTP proxy with a user and password, `http://user:password@proxy.eu.example.com:8080`. Replace it with the URL of your own proxy, and leave out `user:password@` if the proxy does not need it. The user and password can only have letters, digits, and `- . _ ~ ! $ & * + , ; =`.

The server that runs Remote Browser must be able to reach the proxy. The proxy may be on a private network, such as `10.0.0.5` or `192.168.1.20`, but `localhost` and loopback, link-local, multicast, or reserved addresses (such as `127.0.0.1` or `169.254.169.254`) are refused. For all of these types, the connection to the proxy itself is not encrypted, so the user and password can be read on the way.

## Use the web interface

1. Click **Launch a browser**.
2. Check **Use proxy** and enter the proxy URL.
3. Click **Launch**.

The proxy is set before the browser starts, so even its first request takes that route. It stays the same when you [suspend and resume](persistence.md) the browser. The browser's page shows the proxy, with its password hidden.

To change the proxy after launch, use the [CLI](cli.md), [API](api.md#configure-a-browser), or [SDK](sdk.md).

## Use the CLI

Install the [CLI](cli.md) and log in first. Launch a browser with the proxy:

```bash
ID=$(remotebrowser create --proxy http://user:password@proxy.eu.example.com:8080 --wait)
```

Check which proxy a browser uses:

```bash
remotebrowser config get $ID
```

Change the proxy of a running browser, or remove it to connect directly again:

```bash
remotebrowser config set $ID --proxy http://user:password@proxy.eu.example.com:8080
remotebrowser config set $ID --no-proxy
```

A change closes the browser's open connections, so none of them keep the old route. Requests in flight at that moment fail, so you may need to reload the page.

The proxy setting is also available in the [SDK](sdk.md), [API](api.md#configure-a-browser), and [MCP](mcp.md).
