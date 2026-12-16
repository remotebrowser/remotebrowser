import { after, beforeEach } from 'node:test';

process.env.PGLITE_DATA_DIR ??= 'memory://';

const importDatabaseAfterTestSetsEnv = () => import('./db/database.js');

beforeEach(async () => {
  const { isDatabaseOpen } = await importDatabaseAfterTestSetsEnv();
  if (!isDatabaseOpen()) return;
  const { resetDatabase } = await import('./db/test-database.js');
  await resetDatabase();
});

after(async () => {
  const { closeDatabase } = await importDatabaseAfterTestSetsEnv();
  await closeDatabase();
});
