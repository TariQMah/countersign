import { databaseUrl } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';

const url = databaseUrl();
if (!url) {
  process.stderr.write(
    JSON.stringify({ error: 'no_database', detail: 'DATABASE_URL is not set' }) + '\n',
  );
  process.exit(1);
}
try {
  const n = await migrate(url);
  process.stdout.write(`${n} applied\n`);
} catch (e) {
  process.stderr.write(
    JSON.stringify({ error: 'migration_failed', detail: (e as Error).message }) + '\n',
  );
  process.exit(1);
}
