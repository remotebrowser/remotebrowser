# Persistence

A browser in Remote Browser is not a throwaway session. **Suspend** it when you do not need it, then **resume** it later, right where it left off.

This is useful when a task continues later. For example, an assistant signs in to a web app today, and carries on tomorrow without a new sign-in.

## How it works

Every browser runs in its own [dedicated virtual machine](isolation.md). This makes it possible to save the whole machine, not just the browser's cookies or a list of its tabs.

- **Suspend** stores the VM state, including all of its memory, on the server's disk, then stops the VM.
- **Resume** loads the VM state from disk and continues the VM.

Because its state is on disk, a suspended browser **does not consume any CPU or RAM** on the server. It only takes disk space.

![Three states of a browser. While it runs, its VM uses CPU, RAM, and disk on the server. Suspend saves the VM state to disk, and the VM then uses no CPU or RAM. Resume loads the state from disk, and the browser runs again right where it left off.](persistence.svg#only-light){: style="width: 720px; max-width: 100%; height: auto" }
![Three states of a browser. While it runs, its VM uses CPU, RAM, and disk on the server. Suspend saves the VM state to disk, and the VM then uses no CPU or RAM. Resume loads the state from disk, and the browser runs again right where it left off.](persistence-dark.svg#only-dark){: style="width: 720px; max-width: 100%; height: auto" }

After a resume, the browser does not restart, and its pages do not reload. Everything is still there: open tabs, cookies, sign-ins, and even a half-filled form. For what is stored on the host, see [Sandboxing](sandboxing.md#lifecycle).

Nothing runs while a browser is suspended, so its network connections may drop. A page that needs a live connection may have to reconnect after the resume. A web app can also still end its own session. If a sign-in expires in the meantime, sign in again.

## Example

This example uses the [CLI](cli.md). Install it and log in first.

Launch a browser, and keep its ID:

```bash
ID=$(remotebrowser create --wait)
```

Use the browser for a while. For example, open its page in the web UI and sign in to a web app, or drive it with a script [over CDP](api.md#connect-over-cdp).

Suspend the browser. It must be running, and only the person who launched it, or a [workspace](workspaces.md) Admin, may suspend or resume it:

```bash
remotebrowser suspend $ID
```

Check its status, which is now `suspended`:

```bash
remotebrowser get $ID
```

Later, even days later, resume the suspended browser with the same ID:

```bash
remotebrowser resume $ID
```

The browser is `running` again, with the same tabs and sign-ins. If a script was connected to it, connect again:

```bash
remotebrowser connect $ID
```

When you no longer need the browser, terminate it. This also works while it is suspended. It deletes the saved state, and cannot be undone:

```bash
remotebrowser delete $ID
```

Suspend and resume are also available from the API ([suspend](api.md#suspend-a-browser), [resume](api.md#resume-a-browser)) and the [SDK](sdk.md).

In the web UI, use the **Suspend** and **Resume** buttons on the browser's page.
