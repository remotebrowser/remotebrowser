# SDK

The SDKs wrap the [REST API](api.md), so a program can manage browsers without making raw HTTP calls.

Every SDK is configured through two environment variables:

- `REMOTEBROWSER_API_KEY`: an API key from the workspace page (see [API keys](api.md#api-keys))
- `REMOTEBROWSER_URL`: the URL of the Remote Browser server

## Node.js

Requires [Node.js](https://nodejs.org) 22 or later.

```bash
npm install @remotebrowser/sdk
```

```js
import RemoteBrowser from '@remotebrowser/sdk';

const client = new RemoteBrowser();
const { browser_id } = await client.browsers.create({ browser: 'chrome' });
const cdpUrl = client.browsers.connectUrl(browser_id);
```

The [CDP](https://chromedevtools.github.io/devtools-protocol/) URL needs the API key in the `Authorization: Bearer` header. Pass `client.authHeaders` as the headers when you connect, for example with [Playwright](https://playwright.dev)'s `connectOverCDP`.

To try it quickly from the command line:

```bash
npx @remotebrowser/sdk create --browser chrome
```

See the repository for the full API, the command-line tool, error handling, and retries.

- Package: [@remotebrowser/sdk](https://www.npmjs.com/package/@remotebrowser/sdk)
- Repository: [remotebrowser/sdk-nodejs](https://github.com/remotebrowser/sdk-nodejs)

## Python

Requires [Python](https://www.python.org) 3.11 or later.

```bash
pip install remotebrowser    # with pip
uv add remotebrowser         # with uv
```

```python
from remotebrowser import RemoteBrowser

client = RemoteBrowser()
browser_id = client.browsers.create(browser="chrome")["browser_id"]
cdp_url = client.browsers.connect_url(browser_id)
```

The [CDP](https://chromedevtools.github.io/devtools-protocol/) URL needs the API key in the `Authorization: Bearer` header. Pass `client.auth_headers` as the headers when you connect, for example with [Playwright](https://playwright.dev/python/)'s `connect_over_cdp`.

To try it quickly from the command line:

```bash
pipx run remotebrowser create --browser chrome    # with pipx
uvx remotebrowser create --browser chrome         # with uv
```

See the repository for the full API, the command-line tool, error handling, and retries.

- Package: [remotebrowser](https://pypi.org/project/remotebrowser/)
- Repository: [remotebrowser/sdk-python](https://github.com/remotebrowser/sdk-python)

## Go

Requires [Go](https://go.dev) 1.25 or later.

```bash
go get github.com/remotebrowser/sdk-go
```

```go
package main

import (
	"context"
	"fmt"
	"log"

	remotebrowser "github.com/remotebrowser/sdk-go"
)

func main() {
	client, err := remotebrowser.NewClient()
	if err != nil {
		log.Fatal(err)
	}
	created, err := client.Browsers.Create(context.Background(), &remotebrowser.CreateParams{Browser: "chrome"})
	if err != nil {
		log.Fatal(err)
	}
	cdpURL, err := client.Browsers.ConnectURL(created.BrowserID)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(cdpURL)
}
```

The [CDP](https://chromedevtools.github.io/devtools-protocol/) URL needs the API key in the `Authorization: Bearer` header. Pass `client.AuthHeaders()` as the headers when you connect, for example with [playwright-go](https://github.com/mxschmitt/playwright-go)'s `ConnectOverCDP`.

See the repository for the full API, error handling, and retries.

- Package: [github.com/remotebrowser/sdk-go](https://pkg.go.dev/github.com/remotebrowser/sdk-go)
- Repository: [remotebrowser/sdk-go](https://github.com/remotebrowser/sdk-go)

## Rust

Requires [Rust](https://www.rust-lang.org) and the [Tokio](https://tokio.rs) async runtime.

```bash
cargo add remotebrowser
cargo add tokio --features macros,rt-multi-thread
```

```rust
use remotebrowser::{CreateParams, RemoteBrowser};

#[tokio::main]
async fn main() -> Result<(), remotebrowser::Error> {
    let client = RemoteBrowser::new()?;
    let params = CreateParams {
        browser: Some("chrome".into()),
        ..Default::default()
    };
    let browser_id = client.browsers().create(&params).await?.browser_id;
    let cdp_url = client.browsers().connect_url(&browser_id)?;
    println!("{cdp_url}");
    Ok(())
}
```

The [CDP](https://chromedevtools.github.io/devtools-protocol/) URL needs the API key in the `Authorization: Bearer` header. Pass `client.auth_headers()` as the headers when you connect, for example with [playwright-rs](https://crates.io/crates/playwright-rs)'s `connect_over_cdp`.

See the repository for the full API, error handling, and retries.

- Package: [remotebrowser](https://crates.io/crates/remotebrowser)
- Repository: [remotebrowser/sdk-rust](https://github.com/remotebrowser/sdk-rust)
