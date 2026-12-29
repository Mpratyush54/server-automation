import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { BootstrapComponent } from './bootstrap.component';
import { ApiService } from '../../services/api.service';
import { of, throwError } from 'rxjs';

describe('BootstrapComponent', () => {
  let apiService: jasmine.SpyObj<ApiService>;

  beforeEach(async () => {
    const spy = jasmine.createSpyObj('ApiService', ['getBootstrapStatus']);

    await TestBed.configureTestingModule({
      imports: [BootstrapComponent],
      providers: [
        provideRouter([]),
        { provide: ApiService, useValue: spy },
      ],
    }).compileComponents();

    apiService = TestBed.inject(ApiService) as jasmine.SpyObj<ApiService>;
  });

  it('should create', () => {
    const fixture = TestBed.createComponent(BootstrapComponent);
    fixture.detectChanges();
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('shows the platformctl install, not the removed bash installer', () => {
    const fixture = TestBed.createComponent(BootstrapComponent);
    const cmd = fixture.componentInstance.installCmd;
    expect(cmd).toContain('https://get.cairnpaas.dev');
    expect(cmd).toContain('sudo platformctl provision');
    expect(cmd).not.toContain('bootstrap.sh');
  });

  it('lists the minimums provision checks, with recommended sizes labelled as such', () => {
    const fixture = TestBed.createComponent(BootstrapComponent);
    fixture.detectChanges();
    const facts = (fixture.nativeElement as HTMLElement).querySelector('.facts')?.textContent || '';
    // platformctl preflight: 4 GB memory and 40 GB free disk.
    expect(facts).toContain('4 GB minimum, 8 GB recommended');
    expect(facts).toContain('40 GB free minimum, 80 GB SSD recommended');
    expect(facts).not.toContain('8 GB minimum');
    expect(facts).not.toContain('80 GB SSD minimum');
  });

  it('should map service status from the bootstrap status endpoint', async () => {
    apiService.getBootstrapStatus.and.returnValue(of({
      services: { postgresql: 'running', redis: 'degraded' },
    }));

    const fixture = TestBed.createComponent(BootstrapComponent);
    const component = fixture.componentInstance;
    await component.loadStatus();

    const byLabel = (label: string) => component.statusServices.find(s => s.label === label);
    expect(byLabel('PostgreSQL')?.status).toBe('running');
    expect(byLabel('Redis')?.status).toBe('degraded');
    expect(byLabel('MongoDB')?.status).toBe('unknown');
    expect(component.loadingStatus).toBeFalse();
  });

  it('shows optional services that are absent as Not installed, with ready copies', async () => {
    apiService.getBootstrapStatus.and.returnValue(of({
      services: { portainer: 'not_installed', grafana: 'running', redis: 'offline' },
      servicePods: { grafana: { ready: 1, total: 1 }, portainer: { ready: 0, total: 0 } },
    }));

    const fixture = TestBed.createComponent(BootstrapComponent);
    const component = fixture.componentInstance;
    await component.loadStatus();

    const byLabel = (label: string) => component.statusServices.find(s => s.label === label);
    expect(byLabel('Portainer')?.status).toBe('not_installed');
    expect(component.statusLabel('not_installed')).toBe('Not installed');
    expect(component.statusLabel('offline')).toBe('Offline');
    expect(byLabel('Grafana')?.pods).toBe('1 of 1');
    expect(byLabel('Portainer')?.pods).toBeUndefined();
  });

  it('should mark integrations configured from the status response', async () => {
    apiService.getBootstrapStatus.and.returnValue(of({
      services: {},
      integrations: { github: true, clickup: false },
    }));

    const fixture = TestBed.createComponent(BootstrapComponent);
    const component = fixture.componentInstance;
    await component.loadStatus();

    const byKey = (key: string) => component.integrations.find(i => i.key === key);
    expect(byKey('github')?.configured).toBeTrue();
    expect(byKey('clickup')?.configured).toBeFalse();
    expect(byKey('gitlab')?.configured).toBeFalse();
  });

  it('should stop loading when the status request fails', async () => {
    apiService.getBootstrapStatus.and.returnValue(throwError(() => new Error('offline')));

    const fixture = TestBed.createComponent(BootstrapComponent);
    const component = fixture.componentInstance;
    await component.loadStatus();

    expect(component.statusServices).toEqual([]);
    expect(component.loadingStatus).toBeFalse();
  });
});
