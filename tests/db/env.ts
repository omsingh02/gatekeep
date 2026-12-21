import { inject } from 'vitest';

// lib/db reads DATABASE_URL on first use: point it at this run's scratch database
process.env.DATABASE_URL = inject('databaseUrl');
