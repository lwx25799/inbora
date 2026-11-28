import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { AuthScreen } from './components/AuthScreen';
import { AccountSecurityCard } from './components/AccountSecurityCard';
import { errorMessages as reasons, explain } from './error-messages';

describe('AuthScreen & error translations', () => {
  test('renders login UI without manual runtime path input or initialization checkboxes', () => {
    const html = renderToStaticMarkup(
      createElement(AuthScreen, {
        serverUrl: 'http://127.0.0.1:18790',
        health: 'online',
        busy: '',
        error: '',
        version: '0.3.5',
        onLogin: () => {},
        onRegister: () => {},
        onSaveServerUrl: () => {},
        onCheckHealth: () => {},
      }),
    );

    expect(html).toContain('登录你的 inbora 账号');
    expect(html).toContain('用户名 / 邮箱 / 手机号');
    expect(html).toContain('认证服务在线');
    expect(html).not.toContain('私有运行目录');
    expect(html).not.toContain('初始化全新目录');
  });

  test('expands server panel automatically when auth server is offline', () => {
    const html = renderToStaticMarkup(
      createElement(AuthScreen, {
        serverUrl: 'http://127.0.0.1:18790',
        health: 'offline',
        busy: '',
        error: '',
        version: '0.3.5',
        onLogin: () => {},
        onRegister: () => {},
        onSaveServerUrl: () => {},
        onCheckHealth: () => {},
      }),
    );

    expect(html).toContain('认证服务未连接');
    expect(html).toContain('pnpm auth:server');
  });

  test('AccountSecurityCard displays user identity and auto-generated workspace mode', () => {
    const html = renderToStaticMarkup(
      createElement(AccountSecurityCard, {
        authState: {
          authEnforced: true,
          authenticated: true,
          serverUrl: 'http://127.0.0.1:18790',
          user: {
            id: '11111111-1111-4111-8111-111111111111',
            username: 'alice_ops',
            email: 'alice@example.com',
            phone: null,
            createdAt: 1700000000000,
            lastLoginAt: 1700000000000,
          },
          expiresAt: 1800000000000,
          workspaceDir: 'C:\\Users\\Demo\\AppData\\Local\\inbora\\workspaces\\11111111',
          customWorkspaceBound: false,
          rememberSession: true,
        },
        busy: '',
        hasUnsavedDraft: false,
        act: async (_label, fn) => fn(),
        onLogout: async () => {},
        onChangePassword: async () => {},
        onBindWorkspace: async () => {},
      }),
    );

    expect(html).toContain('alice_ops');
    expect(html).toContain('alice@example.com');
    expect(html).toContain('自动生成独立目录');
    expect(html).toContain('退出登录 / 切换账号');
  });

  test('translates all AUTH_* error codes to clear Chinese copy', () => {
    const codes = [
      'AUTH_REQUIRED',
      'AUTH_INVALID_CREDENTIALS',
      'AUTH_USERNAME_TAKEN',
      'AUTH_EMAIL_TAKEN',
      'AUTH_PHONE_TAKEN',
      'AUTH_CONTACT_REQUIRED',
      'AUTH_PASSWORD_WEAK',
      'AUTH_RATE_LIMITED',
      'AUTH_ACCOUNT_DISABLED',
      'AUTH_SESSION_EXPIRED',
      'AUTH_SERVER_UNREACHABLE',
      'AUTH_SERVER_TIMEOUT',
      'AUTH_SERVER_URL_INVALID',
      'AUTH_SERVER_INVALID_RESPONSE',
      'AUTH_LOGOUT_REQUIRED',
      'AUTH_WORKSPACE_MISMATCH',
      'AUTH_WORKSPACE_BIND_NOT_FOUND',
      'INVALID_USERNAME',
      'INVALID_EMAIL',
      'INVALID_PHONE',
      'INVALID_IDENTIFIER',
    ];
    for (const code of codes) {
      expect(reasons[code], code).toBeTruthy();
      expect(explain(code)).toBe(reasons[code]);
    }
  });
});
