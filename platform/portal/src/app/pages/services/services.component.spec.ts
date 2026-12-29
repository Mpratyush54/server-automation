import { TestBed } from '@angular/core/testing';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { ServicesComponent } from './services.component';
import { ApiService } from '../../services/api.service';
import { of } from 'rxjs';
import { ToastService } from '../../shared/feedback/feedback.service';
import { asContract } from '../../testing/fixture';
import type { ServiceRegistrationDto } from '../../contracts';

describe('ServicesComponent', () => {
  let apiService: jasmine.SpyObj<ApiService>;

  beforeEach(async () => {
    const spy = jasmine.createSpyObj('ApiService', ['getServiceRegistrations', 'registerService']);

    await TestBed.configureTestingModule({
      imports: [ServicesComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ApiService, useValue: spy },
      ],
    }).compileComponents();

    apiService = TestBed.inject(ApiService) as jasmine.SpyObj<ApiService>;
    apiService.getServiceRegistrations.and.returnValue(of([]));
  });

  it('should create', () => {
    const fixture = TestBed.createComponent(ServicesComponent);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('should load the registered services (GET /sdk/registrations)', async () => {
    apiService.getServiceRegistrations.and.returnValue(of(asContract<ServiceRegistrationDto[]>([
      { id: 'r1', projectId: 'p1', serviceName: 'svc1', lastSeen: '2026-12-01T00:00:00.000Z', isActive: true },
    ])));

    const fixture = TestBed.createComponent(ServicesComponent);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(fixture.componentInstance.registrations.length).toBe(1);
  });

  it('should register a service', async () => {
    apiService.registerService.and.returnValue(of({}));
    const ok = spyOn(TestBed.inject(ToastService), 'ok');

    const fixture = TestBed.createComponent(ServicesComponent);
    fixture.componentInstance.reg = {
      serviceName: 'my-svc',
      projectName: 'test',
      environmentName: 'production',
      version: '1.0.0',
      branch: 'main',
      dbTypes: 'postgres,redis',
    };

    await fixture.componentInstance.register();

    expect(apiService.registerService).toHaveBeenCalledWith(jasmine.objectContaining({
      serviceName: 'my-svc',
      dbTypes: ['postgres', 'redis'],
    }));
    expect(ok).toHaveBeenCalledWith('Service registered');
  });
});
