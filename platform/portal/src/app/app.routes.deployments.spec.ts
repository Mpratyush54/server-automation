import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { routes } from './app.routes';

@Component({ standalone: true, template: '' })
class StubComponent {}

/** The old /deployments page is gone; each project's page has its deployments. */
describe('/deployments', () => {
  it('redirects to the project list', async () => {
    const real = routes.find((r) => r.path === 'deployments')!;
    expect(real.loadComponent).toBeUndefined();
    TestBed.configureTestingModule({ providers: [provideRouter([real, { path: 'projects', component: StubComponent }])] });
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/deployments');
    expect(router.url).toBe('/projects');
  });
});
