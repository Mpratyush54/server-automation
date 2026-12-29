import { Injectable, Inject, OnDestroy } from '@angular/core';
import { HttpInterceptor, HttpRequest, HttpHandler, HttpEvent, HttpErrorResponse, HttpResponse } from '@angular/common/http';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { HttpBackend, HttpClient } from '@angular/common/http';
import { PLATFORM_CONFIG, PlatformConfig } from './platform-config';
import { isPlatformSdkUrl, platformHeaders, redactSensitive } from './platform-http';
import { ApiMetricsBatcher, normalizeApiRoute, sendWithKeepalive } from './api-metrics';

/** Low-cardinality, credential-free route for a metered request. */
export function metricRoute(url: string): string {
  return redactSensitive(normalizeApiRoute(url));
}

@Injectable()
export class PlatformHttpInterceptor implements HttpInterceptor, OnDestroy {
  /**
   * Telemetry goes straight to HttpBackend so it never re-enters the
   * HTTP_INTERCEPTORS chain (which would meter the metric call itself, forever).
   */
  private readonly http: HttpClient;
  /** Metrics are posted in batches: every 5 s, every 20 items, and on pagehide. */
  readonly batcher: ApiMetricsBatcher;

  constructor(
    @Inject(PLATFORM_CONFIG) private config: PlatformConfig,
    backend: HttpBackend,
  ) {
    this.http = new HttpClient(backend);
    const url = `${(this.config.apiBase || '').replace(/\/+$/, '')}/api/sdk/api-metrics`;
    this.batcher = new ApiMetricsBatcher({
      projectId: this.config.projectId,
      send: (body, unloading) => {
        // sendBeacon cannot carry the Bearer token, so use a keepalive fetch on page unload.
        if (unloading && sendWithKeepalive(url, this.config.token, body)) return;
        this.http.post(url, body, { headers: platformHeaders(this.config) }).subscribe({ error: () => {} });
      },
    });
  }

  intercept(req: HttpRequest<any>, next: HttpHandler): Observable<HttpEvent<any>> {
    // Never meter the SDK's own Platform API calls.
    if (isPlatformSdkUrl(this.config, req.url)) {
      return next.handle(req);
    }
    const start = Date.now();

    return next.handle(req).pipe(
      tap({
        next: (event) => {
          if (event instanceof HttpResponse) this.record(req, event.status, Date.now() - start);
        },
        error: (error: HttpErrorResponse) => {
          this.record(req, error?.status ?? 0, Date.now() - start);
        },
      }),
    );
  }

  /** Send queued metrics now (also runs when the injector is destroyed). */
  flush(): void {
    this.batcher.flush();
  }

  ngOnDestroy(): void {
    this.batcher.stop();
  }

  private record(req: HttpRequest<any>, statusCode: number, durationMs: number): void {
    try {
      this.batcher.add({
        route: metricRoute(req.url),
        method: req.method.toUpperCase(),
        statusCode,
        durationMs,
        environment: this.config.environment || 'production',
        timestamp: new Date().toISOString(),
      });
    } catch {}
  }
}
