import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { MfaService } from '../../services/mfa.service';
import { StepUpService } from '../../services/step-up.service';
import { ToastService, DialogService, errorText } from '../../shared/feedback/feedback.service';

@Component({
  selector: 'app-users',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './users.component.html',
  styleUrl: './users.component.css'
})
export class UsersComponent implements OnInit {
  users: any[] = [];
  showModal = false;
  isEditMode = false;
  canManage = false;
  loadError = '';

  currentUser = {
    id: '',
    name: '',
    email: '',
    username: '',
    role: 'developer',
    password: '',
    gitlabId: '',
    githubId: '',
    isActive: true,
    sendInvite: true,
  };

  isAdmin = false;
  private mfa = inject(MfaService);
  private stepUp = inject(StepUpService);

  private toast = inject(ToastService);
  private dialog = inject(DialogService);

  constructor(private api: ApiService, private auth: AuthService) {}

  roleLabel(role: string): string {
    return ({ admin: 'Admin', devops: 'DevOps', tech_lead: 'Tech lead', developer: 'Developer', viewer: 'Viewer' } as Record<string, string>)[role] || role;
  }

  /** Admin reset of a user's MFA (lost device); needs the admin's own recent second factor (#24). */
  async resetMfa(u: any) {
    if (!this.isAdmin) return;
    const ok = await this.dialog.confirm({
      title: `Reset two-factor authentication for ${u.email}?`,
      message: 'Their authenticator is removed. They enrol a new one at next sign-in if their role requires it.',
      confirmLabel: 'Reset two-factor',
      danger: true,
    });
    if (!ok) return;
    try {
      await this.stepUp.run(() => firstValueFrom(this.mfa.adminReset(u.id, 'reset from portal')), `Reset two-factor for ${u.email}`);
      this.toast.ok(`Two-factor authentication reset for ${u.email}`);
      await this.loadUsers();
    } catch (err: any) {
      this.toast.error('Two-factor was not reset: ' + errorText(err));
    }
  }

  /** The API lets only admins change or delete an admin account (and grant the admin role). */
  canEditUser(u: any): boolean {
    return this.canManage && (this.isAdmin || u?.role !== 'admin');
  }

  async ngOnInit() {
    this.canManage = this.auth.canManageUsers();
    this.isAdmin = this.auth.isAdmin();
    await this.loadUsers();
  }

  async loadUsers() {
    this.loadError = '';
    try {
      this.users = await firstValueFrom(this.api.getUsers());
    } catch (err: any) {
      this.loadError = errorText(err, 'Failed to load users');
      this.users = [];
    }
  }

  openCreateModal() {
    if (!this.canManage) return;
    this.isEditMode = false;
    this.currentUser = {
      id: '',
      name: '',
      email: '',
      username: '',
      role: 'developer',
      password: '',
      gitlabId: '',
      githubId: '',
      isActive: true,
      sendInvite: true,
    };
    this.showModal = true;
  }

  openEditModal(user: any) {
    if (!this.canEditUser(user)) return;
    this.isEditMode = true;
    this.currentUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      username: user.username || '',
      role: user.role,
      password: '',
      gitlabId: user.gitlabId || '',
      githubId: user.githubId || '',
      isActive: user.isActive !== false,
      sendInvite: false,
    };
    this.showModal = true;
  }

  closeModal() {
    this.showModal = false;
  }

  async saveUser() {
    if (!this.canManage) return;
    if (!this.isEditMode && (!this.currentUser.password || this.currentUser.password.length < 8)) {
      this.toast.warn('Enter a password of at least 8 characters so the user can sign in.');
      return;
    }
    try {
      const payload: any = {
        name: this.currentUser.name,
        email: this.currentUser.email,
        username: this.currentUser.username || undefined,
        role: this.currentUser.role,
        gitlabId: this.currentUser.gitlabId || null,
        githubId: this.currentUser.githubId || null,
        isActive: this.currentUser.isActive,
      };
      if (this.currentUser.password) payload.password = this.currentUser.password;

      let message = 'User saved';
      if (this.isEditMode) {
        await firstValueFrom(this.api.updateUser(this.currentUser.id, payload));
      } else {
        payload.sendInvite = this.currentUser.sendInvite;
        const created: any = await firstValueFrom(this.api.createUser(payload));
        message = created?.inviteEmail === 'queued' ? 'User created. Sign-in email sent.'
          : created?.inviteEmail === 'not_configured' ? 'User created. No email sent: email is off in Settings.'
          : 'User created';
      }
      this.showModal = false;
      this.toast.ok(message);
      await this.loadUsers();
    } catch (err: any) {
      this.toast.error('User was not saved: ' + errorText(err));
    }
  }

  async deleteUser(id: string) {
    if (!this.canManage) return;
    const user = this.users.find((x) => x.id === id);
    const who = user?.email || user?.name || 'this user';
    const ok = await this.dialog.confirm({
      title: `Delete ${who}?`,
      message: 'The account is removed and they can no longer sign in. This cannot be undone.',
      confirmLabel: 'Delete user',
      danger: true,
      typeToConfirm: user?.email || undefined,
    });
    if (!ok) return;
    try {
      await firstValueFrom(this.api.deleteUser(id));
      this.toast.ok('User deleted');
      await this.loadUsers();
    } catch (err: any) {
      this.toast.error('User was not deleted: ' + errorText(err));
    }
  }
}
