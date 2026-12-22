import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { setup } from 'xstate';
import { standardSchemaValidator } from 'xstate/validation';
import { z } from 'zod';
import { testPaths, formatTestCoverage, assertTestCoverage } from '@xstate/test/paths';
import { createPlaywrightSut } from '@xstate/test/playwright';

const role = z.enum(['User', 'Admin']);
const noRole = z.object({ role: z.null() });
const hasRole = z.object({ role });

const invitationMachine = setup({
  validator: standardSchemaValidator(),
  schemas: { context: z.object({ role: role.nullable() }) },
  states: {
    noInvite: { schemas: { context: noRole } },
    pending: { schemas: { context: hasRole } },
    member: { schemas: { context: hasRole } },
    deleted: { schemas: { context: noRole } }
  }
}).createMachine({
  id: 'invitation',
  context: { role: null },
  initial: 'noInvite',
  states: {
    noInvite: {
      initial: 'roster',
      states: {
        roster: {
          description: 'Collaborators, no row for pat.',
          on: { OPEN_INVITE: { target: 'inviting' } }
        },
        inviting: {
          description: 'Invite form with one email.',
          on: {
            SUBMIT_INVITES: { target: '#invitation.pending.live.sent', context: { role: 'User' } },
            CANCEL: { target: 'roster' }
          }
        },
        withoutWorkspace: {
          description: 'pat opened the link of a deleted invite: signed in, only Personal is listed.',
          on: { ADMIN_VIEWS_ROSTER: { target: 'roster' } }
        }
      }
    },
    pending: {
      initial: 'live',
      states: {
        live: {
          description: 'The newest link works.',
          initial: 'sent',
          states: {
            sent: {
              description: 'Collaborators: "Invited 1 person", pending row with role, "Link works until".',
              on: {
                LINK_EXPIRES: { target: '#invitation.pending.expired' },
                RESEND: { target: 'resent' },
                DELETE_INVITE: { target: '#invitation.deleted.justDeleted', context: { role: null } },
                INVITEE_OPENS_LINK: { target: 'confirming' },
                INVITEE_OPENS_LINK_SIGNED_IN: { target: '#invitation.member.joined' },
                INVITEE_OPENS_LINK_AS_OTHER: { target: 'wrongAccount' }
              }
            },
            resent: {
              description: 'Collaborators: "Sent a new link". The older link is stopped.',
              on: {
                LINK_EXPIRES: { target: '#invitation.pending.expired' },
                DELETE_INVITE: { target: '#invitation.deleted.justDeleted', context: { role: null } },
                INVITEE_OPENS_LINK: { target: 'confirming' },
                INVITEE_OPENS_LINK_SIGNED_IN: { target: '#invitation.member.joined' },
                INVITEE_OPENS_LINK_AS_OTHER: { target: 'wrongAccount' },
                INVITEE_OPENS_OLD_LINK: { target: '#invitation.pending.linkExpired' }
              }
            },
            confirming: {
              description: 'pat, signed out, on /continue: "Join" names the workspace and the inviter.',
              on: { INVITEE_CONFIRMS: { target: '#invitation.member.joined' } }
            },
            wrongAccount: {
              description: 'pat is signed in as someone else: the link is not valid for that account.',
              on: { SIGN_OUT_AND_REOPEN: { target: 'confirming' } }
            }
          }
        },
        expired: {
          description: 'Collaborators: red "Link expired" tag, Resend is the main button.',
          on: {
            RESEND: { target: 'live.resent' },
            DELETE_INVITE: { target: '#invitation.deleted.justDeleted', context: { role: null } },
            INVITEE_OPENS_EXPIRED_LINK: { target: 'linkExpired' }
          }
        },
        linkExpired: {
          description: 'pat opened a dead link. The invite still waits; signing in joins.',
          on: { INVITEE_SIGNS_IN: { target: '#invitation.member.joined' } }
        }
      }
    },
    member: {
      initial: 'joined',
      states: {
        joined: { description: 'pat on /workspaces: the workspace is active, with the role from the invite.' }
      }
    },
    deleted: {
      description: 'pat has no row, but the deleted link is still in the inbox.',
      initial: 'justDeleted',
      states: {
        justDeleted: {
          description: '"Deleted the invite for pat@example.com. Invite again".',
          on: {
            INVITE_AGAIN: { target: 'invitingAgain' },
            INVITEE_OPENS_DELETED_LINK: { target: '#invitation.noInvite.withoutWorkspace' }
          }
        },
        quiet: {
          description: 'Collaborators after Cancel: no message, no row for pat.',
          on: { INVITEE_OPENS_DELETED_LINK: { target: '#invitation.noInvite.withoutWorkspace' } }
        },
        invitingAgain: {
          description: 'Invite people with pat already filled in.',
          on: {
            SUBMIT_INVITES: { target: '#invitation.pending.live.sent', context: { role: 'User' } },
            CANCEL: { target: 'quiet' }
          }
        }
      }
    }
  }
});

const fetchLatestNonce = async (email) => {
  const response = await fetch(`${process.env.E2E_BASE_URL}/dev/nonces?email=${encodeURIComponent(email)}`);
  const { nonce } = await response.json();
  return nonce;
};

const signIn = async (page, email) => {
  await page.goto('/signin');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('To sign in, click the link sent to')).toBeVisible();
  await page.goto(`/continue?nonce=${await fetchLatestNonce(email)}`);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL('/');
};

const noBrowserSut = { create: () => ({ send: () => {} }) };
const plan = await testPaths(invitationMachine, { pathGenerator: 'edges', sut: noBrowserSut });
const eventsOf = (path) => path.steps.map((step) => step.event.type).join(' ');
const isPrefixOfAnotherWalk = (path, all) =>
  all.some((other) => other !== path && eventsOf(other).startsWith(`${eventsOf(path)} `));
const walks = plan.results
  .map((result) => result.path)
  .filter((path) => path.steps.length > 0)
  .filter((path, _, all) => !isPrefixOfAnotherWalk(path, all));

const stateName = (value) =>
  typeof value === 'string' ? value : Object.entries(value).map(([key, child]) => `${key}.${stateName(child)}`)[0];
const routeOf = (path) =>
  ['noInvite.roster', ...path.steps.map((step) => `${step.event.type} → ${stateName(step.state.value)}`)].join(' → ');

const pageSut = (page, testInfo, path) => {
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `e2e-model-invite-admin-${suffix}@example.com`;
  const patEmail = `e2e-model-invite-pat-${suffix}@example.com`;
  const otherEmail = `e2e-model-invite-other-${suffix}@example.com`;
  const workspaceName = `Invite ${suffix}`;
  const contexts = [];
  const linksSentToPat = [];
  let inviteePage = null;
  let patSignedIn = null;
  let otherSignedIn = null;

  const newPage = async () => {
    const context = await page.context().browser().newContext({ baseURL: testInfo.project.use.baseURL });
    contexts.push(context);
    return context.newPage();
  };

  const walkSends = (type) => path.steps.some((step) => step.event.type === type);
  const signInInviteesBeforeInviting = async () => {
    if (walkSends('INVITEE_OPENS_LINK_SIGNED_IN')) {
      patSignedIn = await newPage();
      await signIn(patSignedIn, patEmail);
    }
    if (walkSends('INVITEE_OPENS_LINK_AS_OTHER')) {
      otherSignedIn = await newPage();
      await signIn(otherSignedIn, otherEmail);
    }
  };

  const openLinkIn = async (invitee) => {
    inviteePage = invitee;
    await inviteePage.goto(`/continue?nonce=${await fetchLatestNonce(patEmail)}`);
  };

  const workspacesListFor = async (signedIn) => (await signedIn.request.get('/workspaces')).text();

  const rememberLinkAfter = async (page, url) => {
    await expect(page).toHaveURL(url);
    linksSentToPat.push(await fetchLatestNonce(patEmail));
  };

  const confirmAsPat = async () => {
    await inviteePage.getByLabel('Email').fill(patEmail);
    await inviteePage.getByRole('button', { name: 'Sign In' }).click();
  };

  const patRow = (page) => page.getByRole('row').filter({ hasText: patEmail });

  const expectNoRowForPat = async (page) => {
    await expect(patRow(page)).toHaveCount(0);
  };

  const sut = createPlaywrightSut(page, {
    testInfo,
    step: (name, body) => test.step(name, body),
    oracles: { pageError: true, unhandledRejection: true, http: 500 },
    reset: async (page) => {
      await page.context().clearCookies();
      await signInInviteesBeforeInviting();
      await signIn(page, adminEmail);
      await page.goto('/workspaces/create');
      await page.getByLabel('Workspace name').fill(workspaceName);
      await page.getByRole('button', { name: 'Create workspace' }).click();
      await expect(page).toHaveURL('/workspace');
    },
    events: {
      OPEN_INVITE: (page) => page.getByRole('link', { name: 'Invite', exact: true }).click(),
      CANCEL: (page) => page.getByRole('link', { name: 'Cancel' }).click(),
      SUBMIT_INVITES: async (page) => {
        await page.getByLabel('Email', { exact: true }).fill(patEmail);
        await page.getByRole('button', { name: 'Send invite' }).click();
        await rememberLinkAfter(page, /\/workspace\?invited=/);
      },
      LINK_EXPIRES: async (page) => {
        const response = await fetch(
          `${process.env.E2E_BASE_URL}/dev/invitations/expire?email=${encodeURIComponent(patEmail)}`,
          { method: 'POST' }
        );
        expect(response.status).toBe(200);
        await page.goto('/workspace');
      },
      RESEND: async (page) => {
        await patRow(page)
          .getByRole('button', { name: /^Resend/ })
          .click();
        await rememberLinkAfter(page, /\/workspace\?resent=/);
      },
      DELETE_INVITE: (page) => patRow(page).getByRole('button', { name: 'Delete' }).click(),
      INVITE_AGAIN: (page) => page.getByRole('link', { name: 'Invite again' }).click(),
      ADMIN_VIEWS_ROSTER: (page) => page.goto('/workspace'),
      INVITEE_OPENS_LINK: async () => openLinkIn(await newPage()),
      INVITEE_OPENS_OLD_LINK: async () => {
        inviteePage = await newPage();
        await inviteePage.goto(`/continue?nonce=${linksSentToPat.at(-2)}`);
      },
      INVITEE_OPENS_EXPIRED_LINK: async () => openLinkIn(await newPage()),
      INVITEE_OPENS_DELETED_LINK: async () => {
        await openLinkIn(await newPage());
        await confirmAsPat();
      },
      INVITEE_OPENS_LINK_SIGNED_IN: () => openLinkIn(patSignedIn),
      INVITEE_OPENS_LINK_AS_OTHER: () => openLinkIn(otherSignedIn),
      SIGN_OUT_AND_REOPEN: () => inviteePage.getByRole('button', { name: 'Sign out and open the link again' }).click(),
      INVITEE_CONFIRMS: confirmAsPat,
      INVITEE_SIGNS_IN: async () => {
        await inviteePage.getByRole('link', { name: 'Sign in' }).click();
        await inviteePage.getByLabel('Email').fill(patEmail);
        await inviteePage.getByRole('button', { name: 'Continue' }).click();
        await expect(inviteePage.getByText('To sign in, click the link sent to')).toBeVisible();
        await inviteePage.goto(`/continue?nonce=${await fetchLatestNonce(patEmail)}`);
        await inviteePage.getByRole('button', { name: 'Sign In' }).click();
      }
    },
    states: {
      '#invitation.noInvite.roster': async (page) => {
        await expect(page).toHaveURL('/workspace');
        await expectNoRowForPat(page);
      },
      '#invitation.noInvite.inviting': async (page) => {
        await expect(page).toHaveURL('/workspace/invite');
        await expect(page.getByLabel('Email', { exact: true })).toHaveValue('');
      },
      '#invitation.noInvite.withoutWorkspace': async () => {
        await expect(inviteePage).toHaveURL('/');
        const list = await workspacesListFor(inviteePage);
        expect(list).toContain('Personal');
        expect(list).not.toContain(workspaceName);
      },
      '#invitation.pending.live.sent': async (page, { context }) => {
        await expect(page).toHaveURL(/\/workspace\?invited=/);
        await expect(page.getByRole('status')).toContainText(
          `Invited 1 person as ${context.role}. The link works until`
        );
        await expect(patRow(page)).toContainText('Pending invite');
        await expect(patRow(page)).toContainText('Link works until');
        await expect(patRow(page)).toContainText(context.role);
      },
      '#invitation.pending.live.resent': async (page) => {
        await expect(page).toHaveURL(/\/workspace\?resent=/);
        await expect(page.getByRole('status')).toContainText(`Sent a new link to ${patEmail}. It works until`);
        await expect(page.getByRole('status')).toContainText('The old link no longer works.');
        await expect(patRow(page)).toContainText('Pending invite');
      },
      '#invitation.pending.live.confirming': async () => {
        await expect(inviteePage).toHaveURL(/\/continue\?nonce=/);
        await expect(inviteePage.getByRole('heading', { name: `Join ${workspaceName}` })).toBeVisible();
        await expect(inviteePage.getByText(`${adminEmail} invited you to ${workspaceName}.`)).toBeVisible();
      },
      '#invitation.pending.live.wrongAccount': async () => {
        await expect(
          inviteePage.getByRole('heading', { name: 'This link is not valid for this account' })
        ).toBeVisible();
        await expect(inviteePage.getByText(`You are signed in as ${otherEmail}`)).toBeVisible();
        expect(await workspacesListFor(otherSignedIn)).not.toContain(workspaceName);
      },
      '#invitation.pending.expired': async (page) => {
        await expect(page).toHaveURL('/workspace');
        await expect(patRow(page)).toContainText('Link expired');
        await expect(patRow(page)).toContainText('The invite still works');
        await expect(patRow(page).getByRole('button', { name: 'Resend invite' })).toBeVisible();
      },
      '#invitation.pending.linkExpired': async () => {
        await expect(inviteePage.getByRole('heading', { name: 'This invite link expired' })).toBeVisible();
        await expect(inviteePage.getByText(`${adminEmail} invited you to ${workspaceName}.`)).toBeVisible();
        await expect(inviteePage.getByRole('button', { name: 'Sign In' })).toHaveCount(0);
      },
      '#invitation.member.joined': async (_page, { context }) => {
        await expect(inviteePage).toHaveURL('/workspaces');
        const row = inviteePage.getByRole('row', { name: workspaceName });
        await expect(row).toContainText('Active');
        await expect(row).toContainText(context.role);
      },
      '#invitation.deleted.justDeleted': async (page) => {
        await expect(page).toHaveURL(/\/workspace\?deleted=/);
        await expect(page.getByRole('status')).toContainText(`Deleted the invite for ${patEmail}.`);
        await expectNoRowForPat(page);
      },
      '#invitation.deleted.quiet': async (page) => {
        await expect(page).toHaveURL('/workspace');
        await expect(page.getByRole('status')).toHaveCount(0);
        await expectNoRowForPat(page);
      },
      '#invitation.deleted.invitingAgain': async (page) => {
        await expect(page).toHaveURL(/\/workspace\/invite\?email=/);
        await expect(page.getByLabel('Email', { exact: true })).toHaveValue(patEmail);
      }
    }
  });
  return { sut, close: () => Promise.all(contexts.map((context) => context.close())) };
};

test.describe('invitation model', () => {
  test('the walks cover every state and transition', async ({}, testInfo) => {
    await testInfo.attach('coverage', {
      body: `${walks.length} walks\n${walks.map(routeOf).join('\n')}\n\n${formatTestCoverage(plan.coverage)}`,
      contentType: 'text/plain'
    });
    assertTestCoverage(plan.coverage, { transitions: 1, stateNodes: 1 });
    expect(plan.coverage.transitions.unknown).toEqual([]);
    expect(plan.coverage.stateNodes.unknown).toEqual([]);
  });

  walks.forEach((path, i) => {
    test(`walk ${i + 1}: ${routeOf(path)}`, async ({ page }, testInfo) => {
      const { sut, close } = pageSut(page, testInfo, path);
      try {
        await testPaths(invitationMachine, { paths: [path], sut });
      } finally {
        await close();
      }
    });
  });
});
