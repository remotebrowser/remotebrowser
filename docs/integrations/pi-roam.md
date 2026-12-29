# Pi Roam

[Pi Roam](https://pi.dev/roam) can use Remote Browser through a skill. The skill tells Pi to launch a browser with the [CLI](../cli.md), drive it with [Playwright](https://playwright.dev) from Node.js or Python, and terminate or suspend it when the task is done.

<video src="pi-roam.mp4" autoplay loop muted playsinline style="max-width: 100%; height: auto"></video>

## Set up

Install Pi Roam from the [Pi download page](https://pi.dev/download). On macOS, you can choose the desktop app or **Server only**. On Linux, only **Server only** is available for now.

On the same machine, install the Remote Browser [CLI](../cli.md):

```bash
curl -fsSL https://remotebrowser.ai/install.sh | bash
```

Log in to your server. This prints a URL and a code. Open the URL, check that it shows the same code, then approve it:

```bash
remotebrowser login <URL>
```

Add the skill:

```bash
mkdir -p ~/.config/pi/skills/remote-browser
curl -fsSL https://remotebrowser.ai/skills/remote-browser/SKILL.md -o ~/.config/pi/skills/remote-browser/SKILL.md
```

## Use

Open Pi Roam:

- **Desktop app**: open **Pi Roam** from your Applications folder.
- **Server only**: run `pi-roam` in a terminal. It starts the server in the background and prints a link. Open the link in your web browser.

Sign in to a model provider if you have not done it yet. Then start a new session and ask Pi for a task in the remote browser:

```text
Open example.com in the remote browser and tell me the page title.
```

Pi finds the skill by itself. A browser keeps running until it is suspended or terminated, so the skill tells Pi to do one of them at the end. To continue later, ask Pi to suspend the browser and keep its ID; a new session can resume it, with its pages, cookies and logins.

To see the browsers that are still running:

```bash
remotebrowser list
```

## Other machines

A Pi Roam session can also work on another machine, such as an SSH host. The skill runs there, so install the CLI, log in, and add the skill on that machine too.
