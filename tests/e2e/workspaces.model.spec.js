import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { createMachine } from 'xstate';
import { testPaths, formatTestCoverage, assertTestCoverage } from '@xstate/test/paths';
import { createPlaywrightSut } from '@xstate/test/playwright';

const EMAIL_ONLY_THE_BROWSER_ACCEPTS = 'someone@localhost';

const START = { invited: false, joined: false, role: 'User' };
const isFreshRoster = (context) => !context.invited && !context.joined;

const workspaceMachine = createMachine({
  id: 'workspace',
  initial: 'personalDashboard',
  context: START,
  states: {
    personalDashboard: { on: { OPEN_CREATE: { target: 'creating' }, OPEN_BROWSER: { target: 'browserWithoutMove' } } },
    browserWithoutMove: {},
    creating: {
      on: {
        SUBMIT_BLANK_NAME: { target: 'nameRejected' },
        SUBMIT_NAME: { target: 'roster' }
      }
    },
    nameRejected: { on: { SUBMIT_NAME: { target: 'roster' } } },
    roster: {
      on: {
        OPEN_INVITE: { target: 'inviting' },
        OPEN_RENAME: { target: 'renaming' },
        OPEN_DELETE: { target: 'deleting' },
        OPEN_MOVE: ({ context }) => (isFreshRoster(context) ? { target: 'moving' } : undefined),
        OPEN_MOVE_WITH_SEVERAL: ({ context }) => (isFreshRoster(context) ? { target: 'choosingTarget' } : undefined),
        COLLABORATOR_JOINS: ({ context }) =>
          context.invited ? { target: 'roster', context: { ...context, invited: false, joined: true } } : undefined,
        PROMOTE: ({ context }) =>
          context.joined && context.role === 'User'
            ? { target: 'roster', context: { ...context, role: 'Admin' } }
            : undefined,
        DEMOTE: ({ context }) =>
          context.joined && context.role === 'Admin'
            ? { target: 'roster', context: { ...context, role: 'User' } }
            : undefined,
        REMOVE: ({ context }) => (context.joined ? { target: 'roster', context: START } : undefined),
        COLLABORATOR_LEAVES: ({ context }) => (context.joined ? { target: 'roster', context: START } : undefined),
        TRANSFER: ({ context }) => (context.joined ? { target: 'rosterAsAdmin' } : undefined),
        VIEW_DASHBOARD: ({ context }) => (isFreshRoster(context) ? { target: 'sharedDashboard' } : undefined)
      }
    },
    sharedDashboard: {
      on: { VIEW_BROWSERS: { target: 'sharedBrowsers' }, MANAGE_COLLABORATORS: { target: 'roster' } }
    },
    sharedBrowsers: { on: { SWITCH_FROM_BREADCRUMB: { target: 'personalHome' } } },
    personalHome: {
      on: {
        VIEW_BROWSERS: { target: 'personalBrowsers' },
        VISIT_ROSTER: { target: 'personalHome' },
        VISIT_DELETE: { target: 'personalHome' },
        VISIT_STALE_PATH: { target: 'stalePathMissing' },
        NEW_FROM_BREADCRUMB: { target: 'newWorkspaceForm' }
      }
    },
    personalBrowsers: { on: { SWITCH_FROM_LIST: { target: 'sharedDashboard' } } },
    stalePathMissing: {},
    newWorkspaceForm: {},
    inviting: {
      on: {
        SUBMIT_BAD_EMAIL: { target: 'badEmailRejected' },
        SUBMIT_INVITE: ({ context }) =>
          context.joined ? undefined : { target: 'inviteSent', context: { ...context, invited: true } },
        INVITE_MEMBER: ({ context }) => (context.joined ? { target: 'memberRejected' } : undefined),
        CANCEL: { target: 'roster' }
      }
    },
    badEmailRejected: { on: { CANCEL: { target: 'roster' } } },
    memberRejected: { on: { CANCEL: { target: 'roster' } } },
    inviteSent: { on: { BACK_TO_ROSTER: { target: 'roster' } } },
    renaming: {
      on: {
        RENAME_BLANK: { target: 'renameRejected' },
        RENAME_SUBMIT: { target: 'roster' },
        CANCEL: { target: 'roster' }
      }
    },
    renameRejected: {
      on: {
        RENAME_SUBMIT: { target: 'roster' },
        CANCEL: { target: 'roster' }
      }
    },
    rosterAsAdmin: { on: { LEAVE: { target: 'workspaceGone' } } },
    moving: { on: { SUBMIT_MOVE: { target: 'browserMoved' }, CANCEL: { target: 'moveCancelled' } } },
    choosingTarget: {
      on: {
        SUBMIT_NO_TARGET: { target: 'targetRejected' },
        SUBMIT_TARGET: { target: 'browserMoved' }
      }
    },
    targetRejected: { on: { SUBMIT_TARGET: { target: 'browserMoved' } } },
    browserMoved: {},
    moveCancelled: {},
    deleting: {
      on: {
        SUBMIT_WRONG_NAME: { target: 'deleteRejected' },
        SUBMIT_RIGHT_NAME: { target: 'workspaceGone' },
        CANCEL: { target: 'roster' }
      }
    },
    deleteRejected: { on: { SUBMIT_RIGHT_NAME: { target: 'workspaceGone' } } },
    workspaceGone: {}
  }
});

const fetchLatestNonce = async (email) => {
  const response = await fetch(`http://localhost:3000/dev/nonces?email=${encodeURIComponent(email)}`);
  const { nonce } = await response.json();
  return nonce;
};

const signIn = async (page, email, landing = '/') => {
  await page.goto('/signin');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('To sign in, click the link sent to')).toBeVisible();
  await page.goto(`/continue?nonce=${await fetchLatestNonce(email)}`);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(landing);
};

const noBrowserSut = { create: () => ({ send: () => {} }) };
const plan = await testPaths(workspaceMachine, {
  pathGenerator: 'edges',
  sut: noBrowserSut
});
const walks = plan.results.map((result) => result.path);

const routeOf = (path) =>
  ['personalDashboard', ...path.steps.map((step) => `${step.event.type} → ${step.state.value}`)].join(' → ');

const pageSut = (page, testInfo) => {
  const walkSuffix = randomUUID().slice(0, 8);
  const ownerEmail = `e2e-model-ws-owner-${walkSuffix}@example.com`;
  const collaboratorEmail = `e2e-model-ws-collaborator-${walkSuffix}@example.com`;
  const workspaceName = `Model ${walkSuffix}`;
  const renamedName = `Renamed ${walkSuffix}`;
  // Kept out of the model's context, where it would double every roster state.
  let currentName = workspaceName;
  let collaboratorContext = null;
  const otherWorkspaceName = `Other ${walkSuffix}`;
  let browserUrl = null;
  let lastStatus = null;

  const collaboratorPage = async () => {
    if (!collaboratorContext) {
      collaboratorContext = await page.context().browser().newContext({ baseURL: testInfo.project.use.baseURL });
      await collaboratorContext.newPage();
    }
    return collaboratorContext.pages()[0];
  };

  const rowOf = (target, email) => target.getByRole('row').filter({ hasText: email });

  const openBrowser = async (page) => {
    await page.goto('/workspaces');
    const personal = rowOf(page, 'Personal').getByRole('button', { name: 'Switch' });
    if (await personal.count()) await personal.click();
    const { publicIds } = await (await page.request.post('/dev/browsers?count=2')).json();
    browserUrl = `/browsers/${publicIds[0]}`;
    await page.goto(browserUrl);
  };

  const openMove = async (page) => {
    await openBrowser(page);
    await page.getByRole('link', { name: 'Move', exact: true }).click();
  };

  const submitMove = (page) => page.getByRole('button', { name: `Move to ${workspaceName}` }).click();

  const sut = createPlaywrightSut(page, {
    testInfo,
    step: (name, body) => test.step(name, body),
    // Rejected forms answer 400 by design, and Chrome logs each as a console
    // error, so only server errors fail a step.
    oracles: { pageError: true, unhandledRejection: true, http: 500 },
    reset: async (page) => {
      await page.context().clearCookies();
      currentName = workspaceName;
      await signIn(page, ownerEmail);
    },
    events: {
      OPEN_CREATE: async (page) => {
        await page.goto('/workspaces');
        await page.getByRole('link', { name: 'Create a new workspace' }).click();
      },
      OPEN_BROWSER: openBrowser,
      OPEN_MOVE: openMove,
      OPEN_MOVE_WITH_SEVERAL: async (page) => {
        await page.goto('/workspaces/create');
        await page.getByLabel('Workspace name').fill(otherWorkspaceName);
        await page.getByRole('button', { name: 'Create workspace' }).click();
        await expect(page).toHaveURL('/workspace');
        await openMove(page);
      },
      SUBMIT_MOVE: submitMove,
      SUBMIT_NO_TARGET: (page) => page.getByRole('button', { name: 'Move', exact: true }).click(),
      SUBMIT_TARGET: async (page) => {
        await page.getByLabel('Shared workspace').selectOption({ label: workspaceName });
        await submitMove(page);
      },
      SUBMIT_BLANK_NAME: async (page) => {
        await page.getByLabel('Workspace name').fill('   ');
        await page.getByRole('button', { name: 'Create workspace' }).click();
      },
      SUBMIT_NAME: async (page) => {
        await page.getByLabel('Workspace name').fill(workspaceName);
        await page.getByRole('button', { name: 'Create workspace' }).click();
      },
      OPEN_INVITE: (page) => page.getByRole('link', { name: 'Invite', exact: true }).click(),
      SUBMIT_BAD_EMAIL: async (page) => {
        await page.getByLabel('Email', { exact: true }).fill(EMAIL_ONLY_THE_BROWSER_ACCEPTS);
        await page.getByRole('button', { name: 'Send invite' }).click();
      },
      SUBMIT_INVITE: async (page) => {
        await page.getByLabel('Email', { exact: true }).fill(collaboratorEmail);
        await page.getByRole('button', { name: 'Send invite' }).click();
      },
      INVITE_MEMBER: async (page) => {
        await page.getByLabel('Email', { exact: true }).fill(collaboratorEmail);
        await page.getByRole('button', { name: 'Send invite' }).click();
      },
      CANCEL: (page) => page.getByRole('link', { name: 'Cancel' }).click(),
      BACK_TO_ROSTER: (page) => page.getByLabel('Breadcrumb').getByRole('link', { name: 'Collaborators' }).click(),
      COLLABORATOR_JOINS: async (page) => {
        const collaborator = await collaboratorPage();
        await signIn(collaborator, collaboratorEmail, '/workspaces');
        await expect(rowOf(collaborator, currentName)).toContainText('Active');
        await page.reload();
      },
      PROMOTE: async (page) => {
        const row = rowOf(page, collaboratorEmail);
        await row.getByRole('combobox').selectOption('Admin');
        await row.getByRole('button', { name: 'Update' }).click();
      },
      DEMOTE: async (page) => {
        const row = rowOf(page, collaboratorEmail);
        await row.getByRole('combobox').selectOption('User');
        await row.getByRole('button', { name: 'Update' }).click();
      },
      REMOVE: async (page) => {
        await rowOf(page, collaboratorEmail).getByRole('link', { name: 'Remove' }).click();
        await page.getByRole('button', { name: 'Remove' }).click();
      },
      COLLABORATOR_LEAVES: async (page) => {
        const collaborator = await collaboratorPage();
        await collaborator.goto('/workspace');
        await collaborator.getByRole('link', { name: 'Leave workspace' }).click();
        await collaborator.getByRole('button', { name: 'Leave workspace' }).click();
        await expect(collaborator).toHaveURL('/workspaces');
        await expect(rowOf(collaborator, 'Personal')).toContainText('Active');
        await page.reload();
      },
      TRANSFER: async (page) => {
        await rowOf(page, collaboratorEmail).getByRole('link', { name: 'Make owner' }).click();
        await page.getByRole('button', { name: 'Make owner' }).click();
      },
      LEAVE: async (page) => {
        await page.getByRole('link', { name: 'Leave workspace' }).click();
        await page.getByRole('button', { name: 'Leave workspace' }).click();
      },
      OPEN_RENAME: (page) => page.getByRole('link', { name: 'Rename this workspace' }).click(),
      RENAME_BLANK: async (page) => {
        await page.getByLabel('Workspace name').fill('   ');
        await page.getByRole('button', { name: 'Rename' }).click();
      },
      RENAME_SUBMIT: async (page) => {
        await page.getByLabel('Workspace name').fill(renamedName);
        await page.getByRole('button', { name: 'Rename' }).click();
        currentName = renamedName;
      },
      OPEN_DELETE: (page) => page.getByRole('link', { name: 'Delete this workspace' }).click(),
      SUBMIT_WRONG_NAME: async (page) => {
        await page.getByLabel('Confirm workspace name').fill(`${currentName} typo`);
        await page.getByRole('button', { name: 'Delete', exact: true }).click();
      },
      SUBMIT_RIGHT_NAME: async (page) => {
        await page.getByLabel('Confirm workspace name').fill(currentName);
        await page.getByRole('button', { name: 'Delete', exact: true }).click();
      },
      VIEW_DASHBOARD: (page) => page.goto('/'),
      VIEW_BROWSERS: (page) => page.goto('/browsers'),
      MANAGE_COLLABORATORS: (page) => page.getByRole('link', { name: 'Manage collaborators' }).click(),
      // Not from /workspaces: the switcher must work from any page.
      SWITCH_FROM_BREADCRUMB: async (page) => {
        await page.getByLabel('Breadcrumb').getByTitle('Switch workspace').click();
        await page.getByRole('button', { name: 'Personal' }).click();
      },
      SWITCH_FROM_LIST: async (page) => {
        await page.goto('/workspaces');
        await rowOf(page, currentName).getByRole('button', { name: 'Switch' }).click();
      },
      VISIT_ROSTER: (page) => page.goto('/workspace'),
      VISIT_DELETE: (page) => page.goto('/workspace/delete'),
      VISIT_STALE_PATH: async (page) => {
        lastStatus = (await page.goto('/Tabcd/browsers')).status();
      },
      NEW_FROM_BREADCRUMB: async (page) => {
        await page.getByLabel('Breadcrumb').getByTitle('Switch workspace').click();
        await page.getByLabel('Breadcrumb').getByRole('link', { name: 'New workspace' }).click();
      }
    },
    states: {
      personalDashboard: async (page) => {
        await expect(page).toHaveURL('/');
        await expect(
          page
            .getByRole('navigation', { name: 'Breadcrumb' })
            .getByRole('link', { name: 'Personal workspace', exact: true })
        ).toBeVisible();
      },
      browserWithoutMove: async (page) => {
        await expect(page.getByRole('link', { name: 'Suspend' })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Move', exact: true })).toHaveCount(0);
        await page.goto(`${browserUrl}/move`);
        await expect(page).toHaveURL(browserUrl);
      },
      moving: async (page) => {
        await expect(page).toHaveURL(`${browserUrl}/move`);
        await expect(page.getByLabel('Shared workspace')).toHaveCount(0);
        await expect(page.getByText('This cannot be undone')).toBeVisible();
        const move = await page.getByRole('button', { name: `Move to ${workspaceName}` }).boundingBox();
        const cancel = await page.getByRole('link', { name: 'Cancel' }).boundingBox();
        expect(Math.abs(move.y - cancel.y)).toBeLessThanOrEqual(1);
      },
      choosingTarget: async (page) => {
        await expect(page).toHaveURL(`${browserUrl}/move`);
        await expect(page.getByLabel('Shared workspace').locator('option')).toHaveCount(3);
        await expect(page.getByLabel('Shared workspace')).toHaveValue('');
      },
      targetRejected: async (page) => {
        await expect(page.getByRole('alert')).toHaveText('Choose a shared workspace to move the browser to.');
      },
      browserMoved: async (page) => {
        await expect(page).toHaveURL(`${browserUrl}?moved=1`);
        await expect(page.locator('.move-notice')).toHaveText(new RegExp(`^\\s*Moved \\S+ to ${workspaceName}\\.\\s*$`));
        await expect(
          page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: workspaceName, exact: true })
        ).toBeVisible();
        await expect(page.getByRole('link', { name: 'Suspend' })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Move', exact: true })).toHaveCount(0);
        await page.goto('/browsers');
        await expect(page.locator('#browser-view tbody').getByRole('row')).toHaveCount(1);
      },
      moveCancelled: async (page) => {
        await expect(page).toHaveURL(browserUrl);
        await expect(
          page
            .getByRole('navigation', { name: 'Breadcrumb' })
            .getByRole('link', { name: 'Personal workspace', exact: true })
        ).toBeVisible();
        const size = page.viewportSize();
        for (const viewport of [size, { width: 375, height: 812 }, { width: 320, height: 640 }]) {
          await page.setViewportSize(viewport);
          const suspend = await page.getByRole('link', { name: 'Suspend' }).boundingBox();
          const terminate = await page.getByRole('link', { name: 'Terminate' }).boundingBox();
          const preview = await page.locator('#browser-preview').boundingBox();
          const move = await page.getByRole('link', { name: 'Move', exact: true }).boundingBox();
          const rightEdge = (box) => box.x + box.width;
          expect(Math.abs(suspend.y - terminate.y)).toBeLessThanOrEqual(1);
          expect(move.y).toBeGreaterThanOrEqual(preview.y + preview.height);
          expect(Math.abs(rightEdge(terminate) - rightEdge(preview))).toBeLessThanOrEqual(1);
          expect(Math.abs(rightEdge(move) - rightEdge(preview))).toBeLessThanOrEqual(1);
        }
        await page.setViewportSize(size);
      },
      creating: async (page) => {
        await expect(page).toHaveURL('/workspaces/create');
        await expect(page.getByRole('alert')).toHaveCount(0);
      },
      nameRejected: async (page) => {
        await expect(page.getByRole('alert')).toHaveText('A workspace name (up to 80 characters) is required.');
        await expect(page.getByLabel('Workspace name')).toBeVisible();
      },
      roster: async (page, { context }) => {
        await expect(page).toHaveURL('/workspace');
        await expect(
          page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: currentName, exact: true })
        ).toBeVisible();
        await expect(page.getByRole('alert')).toHaveCount(0);
        const row = rowOf(page, collaboratorEmail);
        await expect(row).toHaveCount(context.invited || context.joined ? 1 : 0);
        if (context.invited) await expect(row).toContainText('Pending invite');
        if (context.joined) await expect(row.getByRole('combobox')).toHaveValue(context.role);
      },
      inviting: async (page) => {
        await expect(page).toHaveURL('/workspace/invite');
        await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
      },
      badEmailRejected: async (page) => {
        await expect(page.getByRole('alert')).toHaveText('A valid email address is required.');
      },
      memberRejected: async (page) => {
        await expect(page.getByRole('alert')).toHaveText('That person is already a collaborator.');
      },
      inviteSent: async (page) => {
        await expect(page).toHaveURL(/\/workspace\/invite\/sent\?email=/);
        await expect(page.getByText(collaboratorEmail)).toBeVisible();
      },
      renaming: async (page) => {
        await expect(page).toHaveURL('/workspace/rename');
        await expect(page.getByLabel('Workspace name')).toHaveValue(currentName);
      },
      renameRejected: async (page) => {
        await expect(page.getByRole('alert')).toHaveText('A workspace name (up to 80 characters) is required.');
      },
      rosterAsAdmin: async (page) => {
        await expect(rowOf(page, collaboratorEmail)).toContainText('Owner');
        await expect(page.getByRole('link', { name: 'Rename this workspace' })).toHaveCount(0);
        await expect(page.getByRole('link', { name: 'Delete this workspace' })).toHaveCount(0);
      },
      deleting: async (page) => {
        await expect(page).toHaveURL('/workspace/delete');
        await expect(page.getByLabel('Confirm workspace name')).toBeVisible();
      },
      deleteRejected: async (page) => {
        await expect(page.getByRole('alert')).toHaveText('That name does not match. The workspace was not deleted.');
      },
      sharedDashboard: async (page) => {
        await expect(page).toHaveURL('/');
        await expect(page.getByLabel('Breadcrumb').getByRole('link', { name: currentName })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Launch a browser' })).toHaveAttribute('href', '/browsers/launch');
        await expect(page.getByRole('link', { name: 'Manage collaborators' })).toHaveAttribute('href', '/workspace');
      },
      sharedBrowsers: async (page) => {
        await expect(page).toHaveURL('/browsers');
        const breadcrumb = page.getByLabel('Breadcrumb');
        await expect(breadcrumb.getByRole('link', { name: currentName })).toBeVisible();
        await expect(breadcrumb.getByText('Browsers')).toBeVisible();
        await expect(page.getByRole('link', { name: 'Launch a browser' })).toHaveAttribute('href', '/browsers/launch');
      },
      personalHome: async (page) => {
        await expect(page).toHaveURL('/');
        await expect(page.getByLabel('Breadcrumb').getByRole('link', { name: 'Personal workspace' })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Manage collaborators' })).toHaveCount(0);
      },
      personalBrowsers: async (page) => {
        await expect(page).toHaveURL('/browsers');
        const breadcrumb = page.getByLabel('Breadcrumb');
        await expect(breadcrumb.getByRole('link', { name: 'Personal workspace' })).toBeVisible();
        await expect(breadcrumb.getByText('Browsers')).toBeVisible();
      },
      stalePathMissing: () => expect(lastStatus).toBe(404),
      newWorkspaceForm: async (page) => {
        await expect(page).toHaveURL('/workspaces/create');
      },
      workspaceGone: async (page) => {
        await expect(page).toHaveURL('/workspaces');
        await expect(rowOf(page, currentName)).toHaveCount(0);
        await expect(rowOf(page, 'Personal')).toContainText('Active');
      }
    }
  });
  return { sut, close: () => collaboratorContext?.close() };
};

test.describe('workspace model', () => {
  test('the walks cover every state and transition', async ({}, testInfo) => {
    await testInfo.attach('coverage', {
      body: `${walks.length} walks\n${walks.map(routeOf).join('\n')}\n\n${formatTestCoverage(plan.coverage)}`,
      contentType: 'text/plain'
    });
    assertTestCoverage(plan.coverage, { states: 1, transitions: 1 });
  });

  walks.forEach((path, i) => {
    test(`walk ${i + 1}: ${routeOf(path)}`, async ({ page }, testInfo) => {
      const { sut, close } = pageSut(page, testInfo);
      try {
        await testPaths(workspaceMachine, { paths: [path], sut });
      } finally {
        await close();
      }
    });
  });
});
