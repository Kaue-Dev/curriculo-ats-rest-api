import 'dotenv/config';
import { createApp } from './app.js';
import { readConfig } from './config/env.js';
import { createPrisma } from './db/prisma.js';

const config = readConfig();
const prisma = createPrisma(config.DATABASE_URL);
const app = await createApp({ config, prisma });

app.addHook('onClose', () => prisma.$disconnect());
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    try {
      await app.close();
    } catch {
      process.exitCode = 1;
    }
  });
}
try {
  await prisma.$queryRaw`SELECT 1`;
  await app.listen({ port: config.PORT, host: config.HOST });
} catch (error) {
  app.log.error({ name: error.name, code: error.code }, 'Falha ao iniciar o servidor.');
  await app.close();
  process.exitCode = 1;
}
