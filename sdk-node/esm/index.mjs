// ES module entry. Re-exports the CommonJS build so `import` and `require` share one client.
// `import platform from '@mpratyush54/sdk-node'` and `(await import(...)).default` are the
// client itself; `import { platform } from '@mpratyush54/sdk-node'` is the same object.
import cjs from '../dist/index.js';

export default cjs;
export const platform = cjs;
export const {
  PlatformClient,
  PostgresManager,
  MongoManager,
  RedisManager,
  StorageClient,
  ConfigClient,
  LoggerClient,
  logger,
  MetricsClient,
  metricsClient,
  normalizePath,
  captureConsole,
  createWinstonTransport,
  createPinoTransport,
  Telemetry,
  traceContext,
} = cjs;
