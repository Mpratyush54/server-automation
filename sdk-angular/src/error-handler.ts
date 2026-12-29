import { Injectable, Inject, ErrorHandler, Injector } from '@angular/core';
import { HttpBackend, HttpClient } from '@angular/common/http';
import { PLATFORM_CONFIG, PlatformConfig } from './platform-config';
import { platformHeaders, redactSensitive } from './platform-http';
import { getRum, reportRumError } from './rum';
import { crashErrorEvent } from './crash-event';

@Injectable()
export class PlatformErrorHandler implements ErrorHandler {
  constructor(
    @Inject(PLATFORM_CONFIG) private config: PlatformConfig,
    private injector: Injector,
  ) {}

  handleError(error: any): void {
    const message = redactSensitive(error?.message || String(error));
    const stack = redactSensitive(error?.stack || '');
    // Angular swallows errors in its zone, so Faro's window.onerror hook never sees them.
    reportRumError(error, { source: 'angular-error-handler' });

    try {
      // HttpBackend bypasses app interceptors (no metrics loop, no foreign headers).
      const http = new HttpClient(this.injector.get(HttpBackend));
      // Also send the crash to error tracking so it shows on the Errors page.
      // Skipped while RUM runs: RUM already forwards the error reported above.
      if (!getRum()) {
        const release = this.config.rum ? this.config.rum.appVersion : undefined;
        http.post(`${this.config.apiBase}/api/sdk/errors`,
          crashErrorEvent(error, { environment: this.config.environment, release, redact: redactSensitive }),
          { headers: platformHeaders(this.config) }).subscribe({ error: () => {} });
      }
      http.post(`${this.config.apiBase}/api/sdk/bug-report`, {
        projectId: this.config.projectId,
        environment: this.config.environment || 'production',
        description: message,
        category: 'angular-error',
        consoleLogs: [
          { level: 'error', message, stack },
        ],
        browserInfo: {
          userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'server',
          url: typeof window !== 'undefined' ? redactSensitive(window.location.href) : '',
        },
        appState: {},
      }, { headers: platformHeaders(this.config) }).subscribe({ error: () => {} });
    } catch {}

    console.error('[Platform] Unhandled error:', error);
  }
}
