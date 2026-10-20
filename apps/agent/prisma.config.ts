import { defineConfig, env } from 'prisma/config';

// used by the prisma CLI (migrate, studio); migrations need the direct (non-pooled) connection
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: env('DIRECT_URL'),
  },
});
