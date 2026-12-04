import { PlatformClient } from './client';
import { captureConsole as captureConsoleTo, CaptureTarget } from './console-capture';

const platform = new PlatformClient();
export default platform;
export { platform };
export { PlatformClient } from './client';
export { PostgresManager } from './db/postgres';
export { MongoManager } from './db/mongo';
export { RedisManager } from './db/redis';
export { StorageClient } from './storage';
export { ConfigClient } from './config';
export { LoggerClient, logger } from './logger';
export { MetricsClient, metricsClient, normalizePath } from './metrics';
export { captureConsole } from './console-capture';
export { createWinstonTransport, createPinoTransport } from './transports';

export { Telemetry, TelemetryConfig } from './telemetry';
export { traceContext } from './telemetry-context';

export type { ErrorEvent, ErrorFrame } from './error-event';

// CommonJS shape: `require('@mpratyush54/sdk-node')` is the client itself, and `.default`,
// `.platform` and every named export still work on it. `__esModule` stays set, so code compiled
// by TypeScript or Babel keeps reading `.default`. ES modules load esm/index.mjs, which
// re-exports this same object (one client per process).
if (typeof module === 'object' && module && module.exports === exports) {
  const target = platform as any;
  const define = (key: string, value: unknown) =>
    Object.defineProperty(target, key, { value, enumerable: false, writable: true, configurable: true });
  for (const key of Object.keys(exports)) {
    if (!(key in target)) define(key, (exports as any)[key]);
  }
  define('__esModule', true);
  // Both a client method (`platform.captureConsole()`) and a named export
  // (`captureConsole(logger)`): accept either call.
  define('captureConsole', (into?: CaptureTarget) =>
    into ? captureConsoleTo(into) : PlatformClient.prototype.captureConsole.call(platform));
  module.exports = target;
}
