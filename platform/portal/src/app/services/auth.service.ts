import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { Observable, firstValueFrom, tap } from 'rxjs';

/** Only same-origin, app-relative return URLs are honoured after login (no open redirects). */
export function safeReturnUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null;
  try {
    const url = new URL(raw, window.location.origin);
    if (url.origin !== window.location.origin) return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

/**
 * Return URL for a sign-in that will run the URL first. Drops the login credentials Cairn puts
 * in the address bar (`token`, and a `code` without `state`) and the default page.
 */
export function returnUrlFor(raw: unknown): string | null {
  const safe = safeReturnUrl(raw);
  if (!safe) return null;
  const url = new URL(safe, window.location.origin);
  url.searchParams.delete('token');
  if (!url.searchParams.has('state')) url.searchParams.delete('code');
  const path = url.pathname + url.search + url.hash;
  if (path === '/' || path === '/dashboard' || path.startsWith('/login') || path.startsWith('/mfa/enroll')) return null;
  return path;
}

/** Shown on the login page when the API says the account is turned off. */
export const ACCOUNT_INACTIVE_MESSAGE = 'Your account is inactive. Ask an administrator to turn it back on.';

/** First-factor result kept for the MFA step (session storage; never a session). */
const MFA_CHALLENGE_KEY = 'plat_mfa_challenge';
/** Where to go after a GitHub/GitLab sign-in or MFA enrolment (session storage, short-lived). */
const RETURN_URL_KEY = 'plat_return_url';
const RETURN_URL_TTL_MS = 10 * 60 * 1000;

@Injectable({ providedIn: 'root' })
export class AuthService {
  private base = '/api';

  constructor(private http: HttpClient, private router: Router) {}

  login(email: string, password: string, username?: string): Observable<any> {
    const body: any = { password };
    if (username) {
      body.username = username.trim();
    } else {
      body.email = email.trim();
    }
    return this.http.post<any>(`${this.base}/auth/login`, body).pipe(
      tap(res => {
        if (res?.mfa_required) this.setPendingChallenge(res.challengeToken);
        else this.storeSession(res);
      })
    );
  }

  /** Pending MFA challenge from a password or GitHub/GitLab login (#24). */
  getPendingChallenge(): string | null {
    try {
      return sessionStorage.getItem(MFA_CHALLENGE_KEY);
    } catch {
      return null;
    }
  }

  setPendingChallenge(token: string | null | undefined) {
    try {
      if (token) sessionStorage.setItem(MFA_CHALLENGE_KEY, token);
      else sessionStorage.removeItem(MFA_CHALLENGE_KEY);
    } catch {
      /* storage unavailable */
    }
  }

  /**
   * Keep a safe return URL across a page change (GitHub/GitLab sign-in, MFA enrolment).
   * Anything that is not a same-origin path is dropped.
   */
  rememberReturnUrl(raw: unknown) {
    try {
      const url = returnUrlFor(raw);
      if (url) sessionStorage.setItem(RETURN_URL_KEY, JSON.stringify({ url, at: Date.now() }));
      else sessionStorage.removeItem(RETURN_URL_KEY);
    } catch {
      /* storage unavailable */
    }
  }

  /** The remembered return URL, once: it is removed as it is read. Null if none, stale or unsafe. */
  takeReturnUrl(): string | null {
    try {
      const raw = sessionStorage.getItem(RETURN_URL_KEY);
      sessionStorage.removeItem(RETURN_URL_KEY);
      if (!raw) return null;
      const { url, at } = JSON.parse(raw);
      if (typeof at !== 'number' || Date.now() - at > RETURN_URL_TTL_MS) return null;
      return returnUrlFor(url);
    } catch {
      return null;
    }
  }

  /** Second step of a login: TOTP or recovery code for the pending challenge. */
  async completeMfaChallenge(code: string): Promise<any> {
    const challengeToken = this.getPendingChallenge();
    if (!challengeToken) throw { status: 401, error: { error: 'invalid_challenge' } };
    const res = await firstValueFrom(this.http.post<any>(`${this.base}/auth/mfa/challenge`, { challengeToken, code }));
    this.setPendingChallenge(null);
    this.storeSession(res);
    return res;
  }

  /** Store a new session token (after MFA verify / step-up) and its profile. */
  replaceSession(res: { token?: string; user?: any }) {
    this.storeSession(res);
  }

  /** Session restricted to MFA enrolment: the role requires MFA and none is set up yet. */
  mfaEnrollmentRequired(): boolean {
    const token = this.getToken();
    return !!token && this.decodeToken(token)?.mfa_enroll === true;
  }

  /**
   * Swap the one-time `?code=` from the GitHub/GitLab callback for a session (POST, never a URL token).
   * Resolves false when the code is invalid, expired or already used, and 'mfa_required' when the
   * user must enter a second factor first (the challenge is kept for the login page).
   */
  async exchangeLoginCode(code: string): Promise<boolean | 'mfa_required'> {
    try {
      const res = await firstValueFrom(this.http.post<any>(`${this.base}/auth/exchange`, { code }));
      if (res?.mfa_required && res.challengeToken) {
        this.setPendingChallenge(res.challengeToken);
        return 'mfa_required';
      }
      if (!res?.token || !res?.user) return false;
      this.storeSession(res);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Reload the profile (role, permissions) from the API. Roles shown in the UI always come from the
   * server, never from client-decoded JWT claims. Resolves false if the session is rejected.
   */
  async loadProfile(): Promise<boolean> {
    this.accountInactive = false;
    try {
      const user = await firstValueFrom(this.http.get<any>(`${this.base}/users/me`));
      if (!user?.id) return false;
      localStorage.setItem('plat_user_profile', JSON.stringify(user));
      this.profileVerified = true;
      return true;
    } catch (err: any) {
      // A deactivated account keeps a valid-looking token: end the session here too.
      if (err?.error?.code === 'account_inactive') {
        this.accountInactive = true;
        this.clearSession();
      }
      return false;
    }
  }

  /** Set when the last profile load found the account deactivated (code account_inactive). */
  accountInactive = false;

  /** True once the profile has been loaded from the API during this page load. */
  profileVerified = false;

  private storeSession(res: { token?: string; user?: any }) {
    if (!res?.token) return;
    localStorage.setItem('plat_auth_token', res.token);
    if (res.user) {
      localStorage.setItem('plat_user_profile', JSON.stringify(res.user));
      this.profileVerified = true;
    } else {
      // Legacy response without a user object: keep only the id; role is loaded from /users/me.
      const decoded = this.decodeToken(res.token);
      localStorage.setItem('plat_user_profile', JSON.stringify({ id: decoded?.id }));
      this.profileVerified = false;
    }
  }

  logout() {
    this.clearSession();
    this.router.navigate(['/login']);
  }

  clearSession() {
    localStorage.removeItem('plat_auth_token');
    localStorage.removeItem('plat_user_profile');
    this.setPendingChallenge(null);
    this.profileVerified = false;
  }

  getToken(): string | null {
    return localStorage.getItem('plat_auth_token');
  }

  /** True only for a real, unexpired JWT — not leftover dummy/passwordless tokens. */
  isAuthenticated(): boolean {
    const token = this.getToken();
    if (!token) return false;
    const decoded = this.decodeToken(token);
    if (!decoded?.id) {
      this.clearSession();
      return false;
    }
    if (typeof decoded.exp === 'number' && decoded.exp * 1000 < Date.now()) {
      this.clearSession();
      return false;
    }
    return true;
  }

  getUser(): any {
    const profile = localStorage.getItem('plat_user_profile');
    return profile ? JSON.parse(profile) : null;
  }

  setUser(user: any) {
    const current = this.getUser() || {};
    localStorage.setItem('plat_user_profile', JSON.stringify({ ...current, ...user }));
  }

  getRole(): string {
    const user = this.getUser();
    return user ? user.role : 'developer';
  }

  isDevOps(): boolean {
    return this.getRole() === 'devops';
  }

  isAdmin(): boolean {
    return this.getRole() === 'admin';
  }

  /** Admin or DevOps can manage users / infra settings */
  canManageUsers(): boolean {
    const role = this.getRole();
    return role === 'admin' || role === 'devops';
  }

  isTechLead(): boolean {
    return this.getRole() === 'tech_lead';
  }

  isTechLeadOrDevOps(): boolean {
    const role = this.getRole();
    return role === 'tech_lead' || role === 'devops' || role === 'admin';
  }

  decodeToken(token: string): any {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const payload = parts[1];
      const decoded = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
      return JSON.parse(decoded);
    } catch {
      return null;
    }
  }
}
