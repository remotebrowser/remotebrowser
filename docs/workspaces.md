# Workspaces

A workspace is a group of people who share browsers. Browsers, [API keys](api.md#api-keys), and [CLI](cli.md) logins all belong to one workspace, so people outside it cannot see or reach them.

## Personal and shared workspaces

Everyone gets a personal workspace when they first sign in. It is only for you: you cannot invite anyone to it, rename it, or delete it.

To work with other people, create a shared workspace. Open the **Workspaces** page and click **Create a new workspace**. A random name is filled in for you; you can change it (up to 80 characters). You become its Owner, and it becomes your active workspace.

## Move browsers to a shared workspace

Your personal workspace stays private, so you cannot invite people to it. To work with others on browsers you already have, move them to a shared workspace. On the **Browsers** page of your personal workspace, click **Move to a shared workspace**. Choose a shared workspace where you can launch browsers, then move all your browsers or choose some. The link shows only when there is a browser to move.

After the move, the browsers follow the access rules of the shared workspace, like browsers launched there:

- Your personal API keys, CLI logins, and browser links stop working for them at once, and open connections made with them are closed. Right after the move, switch your project to an API key of the shared workspace: the page you land on has a button to create one.
- Running browsers keep running. They keep their names and ids, and you stay their creator.
- A browser that is still starting is not moved. Move it once it is running.

Browsers cannot be moved out of a shared workspace, and your personal API keys and CLI logins stay in your personal workspace.

## Switch workspaces

You work in one workspace at a time, chosen per sign-in session. Use the workspace name at the start of the breadcrumbs, or the **Workspaces** page, to switch. The browsers you see and launch in the web UI are those of the active workspace.

Each form remembers the workspace it was shown for. If you switch in another tab and then submit an old form, Remote Browser rejects it with HTTP 409 and asks you to reload. This stops a change from landing in the wrong workspace.

## Network usage

The **Network usage** page, linked from the workspace's home page, shows how many bytes the browsers in the workspace received and sent on the internet, per minute, over the last hour, 6 hours, or 24 hours, or per 10 minutes over 7 days. Below the chart, each browser has its total for that time. Click a browser to see only its own usage. The page updates each minute. Every member can see it.

The usage of a browser stays after it is terminated. See [VM](vm.md#network-usage) for how it is counted.

## Roles

A shared workspace has three roles:

| Role  | What they can do                                                                                                             |
| ----- | ---------------------------------------------------------------------------------------------------------------------------- |
| User  | Launch browsers, and terminate, suspend, or resume their own. Manage their own API keys. Leave the workspace.                |
| Admin | All of the above, for every member's browsers and API keys. Invite people. Change roles and remove members below their rank. |
| Owner | All of the above. Change the role of, or remove, any other member. Transfer ownership. Delete the workspace.                 |

Each workspace has exactly one Owner. In your personal workspace, you are the Owner.

An Admin can only act on Users. For example, an Admin can make a User an Admin, but cannot change or remove another Admin. Only the Owner can do that. This way, two Admins cannot remove each other.

## Invite people

Admins and Owners can invite people from the **Collaborators** page. Remote Browser emails the invite to that address. The person joins as a User; an Admin can change the role after they join.

The link in the email works for 5 minutes, because it also signs the person in. The invite itself does not expire. If the link is too old, the person can sign in at `/signin` with the same email address, and they join the workspace then. An expired link says this too, and names the workspace and who sent the invite.

Until they join, Admins and Owners see the invite on the Collaborators page, with its role and the time until which the link works. When the link has expired, the row shows **Link expired**. The time is shown in your own time zone.

When the person joins, the new workspace becomes their active workspace, and they land on the **Workspaces** page. This also works if they are already signed in with the invited address. The link works only for the address it was sent to: opened while signed in to another account, it changes nothing and offers to sign out and open it again.

If the email cannot be sent, the Invite page shows the error and no invite is kept, so you can try again. If the address already had a pending invite, that invite stays.

Each pending invite has two buttons:

- **Resend** sends a new link. Only the newest link works: an older link then says that it expired, like a link that is too old. Inviting the same address again from the Invite page does the same, and does not add a second invite.
- **Delete** removes the invite at once, without a confirm step. The message after it has an **Invite again** link that opens the Invite page with the address filled in. The link that was already sent still signs the person in, but they do not join the workspace.

## Leave or remove members

Any member except the Owner can leave a workspace with **Leave workspace**. An Admin or Owner can remove a member below their own rank.

When someone leaves or is removed, their API keys for that workspace are deleted, and any API sessions those keys opened are closed. Otherwise, the keys would work again if the same person were invited back.

## Transfer ownership

The Owner cannot leave or be removed, so the workspace always has someone who can manage it. To hand it over, the Owner clicks **Make owner** next to another member. That member becomes the Owner, and the old Owner becomes an Admin. After that, the old Owner can leave like anyone else.

## Rename a workspace

The Owner can rename a shared workspace from the Collaborators page, with **Rename this workspace**. The rule is the same as when you create one: up to 80 characters. Browsers, API keys, and CLI logins are not affected. Your personal workspace cannot be renamed.

## Delete a workspace

The Owner can delete a shared workspace from the bottom of the Collaborators page. To confirm, type the workspace's exact name. This cannot be undone: it removes every member and pending invite, and deletes the workspace's API keys, CLI logins, and browser records. API sessions opened with those keys are closed.
