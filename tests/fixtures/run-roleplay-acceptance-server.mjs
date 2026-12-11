import { config } from '../../server/config.mjs';
import { createRuntime } from '../../server.mjs';

const port = Number.parseInt(process.env.CHUANSHU_WEB_PORT || '4178', 10);
const runtime = await createRuntime({ ...config, port, urlTimeoutMs: 1_000 });
runtime.server.listen(port, config.host, () => {
  process.stdout.write(`Acceptance Web runtime listening on http://${config.host}:${port}.\n`);
});

const stop = async () => {
  runtime.server.close();
  await runtime.db.checkpoint().catch(() => {});
  await runtime.db.close().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
