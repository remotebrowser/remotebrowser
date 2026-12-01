// The instruction for a coding assistant. It holds no secret: the browser ID
// alone does not grant access, as the assistant must log in with the CLI. So
// the page can show it in full.
const codingInstruction = (origin, browserId) => `Act as my Remote Browser operator. Use the Remote Browser CLI
(\`remotebrowser\`, from https://github.com/remotebrowser/cli) to
connect to the instance at \`${origin}\`. Only stop to ask
me if a step fails.

## 1. Set up and log in

- If \`remotebrowser\` isn't installed, install it by following the
  repository's README.
- Run \`remotebrowser status\` to check whether I'm logged in.
- If I'm not, run \`remotebrowser login ${origin}\`. It uses
  the OAuth 2.0 Device Authorization Grant (RFC 8628) and opens my
  default web browser. Show me the device code and wait for me to
  approve it.

## 2. Connect to the browser

- Use the existing browser with the ID \`${browserId}\`. Do not create
  a new one.
- Get its CDP WebSocket URL with \`remotebrowser connect ${browserId}\`.
- The CDP endpoint needs the header
  \`Authorization: Bearer <token>\`. Get the token from
  \`remotebrowser token\`, but never print it or write it to a file.
  Pass it to the script through an environment variable.

## 3. Take a screenshot with Playwright

- Use Node.js if it's available. Otherwise, use Python.
- Install \`playwright\` package in the current directory.
  You don't need a local browser download.
- Write and run a script that connects with \`connectOverCDP\`.
  It should read the URL and the token from environment variables
  and send the Authorization header.
- The script should reuse the existing context and page if there is
  one, open https://www.google.com, print the page title, and save a
  screenshot as \`google.png\`.
- Run the script.

## 4. Report

- Do not delete the browser. I'm still using it.
- Report the CDP URL, the script and screenshot paths, and whether
  each step succeeded.`;

export { codingInstruction };
