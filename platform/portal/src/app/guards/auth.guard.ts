import { inject } from '@angular/core';
import { Router, CanActivateFn } from '@angular/router';
import { isPublicMarketingHost } from './public-domain.guard';
import { ACCOUNT_INACTIVE_MESSAGE, AuthService, returnUrlFor } from '../services/auth.service';

/**
 * Session tokens are never accepted from the URL. After GitHub/GitLab login the API redirects to
 * `/dashboard?code=<one-time code>`, which is swapped for a session over POST /api/auth/exchange.
 * Roles always come from the API profile (/api/users/me), not from client-decoded JWT claims.
 */
export const authGuard: CanActivateFn = async (_route, state) => {
  const router = inject(Router);
  const auth = inject(AuthService);

  // Public marketing site never serves the authenticated app.
  if (isPublicMarketingHost()) {
    return router.createUrlTree(['/']);
  }

  const urlParams = new URLSearchParams(window.location.search);
  // Cairn's own login redirect is `?code=` alone. A `code` that comes with `state` belongs to
  // a third party: GitHub's App Manifest flow returns to /settings?code=&state=, and that code
  // must reach the page (git-connect) untouched, not be spent as a login code (which would
  // also end the admin's session).
  const loginCode = urlParams.has('state') ? null : urlParams.get('code');
  if (urlParams.has('token') || loginCode) {
    // Strip credentials from the address bar / history before anything else runs.
    const clean = new URL(window.location.href);
    clean.searchParams.delete('token');
    clean.searchParams.delete('code');
    window.history.replaceState(window.history.state, '', clean.pathname + clean.search + clean.hash);
  }

  if (loginCode) {
    auth.clearSession();
    const ok = await auth.exchangeLoginCode(loginCode);
    if (ok === 'mfa_required') {
      return router.createUrlTree(['/login'], { queryParams: { mfa: '1' } });
    }
    if (!ok) {
      return router.createUrlTree(['/login'], { queryParams: { error: 'Sign-in link expired. Please sign in again.' } });
    }
    // The remembered return URL stays for the enrolment screen, which uses it when done.
    if (auth.mfaEnrollmentRequired()) return router.createUrlTree(['/mfa/enroll']);
    // GitHub/GitLab always land on /dashboard: go back to the page the sign-in started from.
    const saved = auth.takeReturnUrl?.();
    if (saved) return router.parseUrl(saved);
    const target = (state?.url || window.location.pathname).split('?')[0];
    return router.parseUrl(target || '/dashboard');
  }

  // Send people to login with the page they asked for, so they come back to it.
  const toLogin = () => {
    const returnUrl = returnUrlFor(state?.url);
    return router.createUrlTree(['/login'], returnUrl ? { queryParams: { returnUrl } } : {});
  };

  if (!auth.isAuthenticated()) {
    return toLogin();
  }

  // Role requires MFA but none is enrolled: the session only reaches the enrolment screen (#24).
  if (auth.mfaEnrollmentRequired()) {
    return router.createUrlTree(['/mfa/enroll']);
  }

  if (!auth.profileVerified) {
    const ok = await auth.loadProfile();
    if (!ok && auth.accountInactive) {
      auth.clearSession();
      return router.createUrlTree(['/login'], { queryParams: { error: ACCOUNT_INACTIVE_MESSAGE } });
    }
    if (!ok && !auth.isAuthenticated()) {
      return toLogin();
    }
  }
  return true;
};
export default authGuard;
