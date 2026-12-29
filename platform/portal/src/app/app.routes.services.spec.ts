import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { routes } from './app.routes';

@Component({ standalone: true, template: '' })
class StubComponent {}

/** The orphaned /services page is gone; old links and bookmarks land on Projects. */
describe('/services redirect', () => {
  it('redirects /services to /projects and loads no services page', async () => {
    const services = routes.filter((r) => r.path === 'services');
    expect(services.length).toBe(1);
    expect(services[0].redirectTo).toBe('/projects');
    expect(services[0].loadComponent).toBeUndefined();
    TestBed.configureTestingModule({ providers: [provideRouter([...services, { path: 'projects', component: StubComponent }])] });
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/services');
    expect(router.url).toBe('/projects');
  });
});
