import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { migrate } from './migrate.js';
import { buildApp } from './app.js';

const config = loadConfig();
const db = createPool(config.databaseUrl);
await migrate(db);
const app = await buildApp(db, config);
await app.listen({ port: config.port, host: '0.0.0.0' });
