import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeycloakAdapter } from '../../src/infrastructure/adapters/keycloak-adapter.ts';

describe('KeycloakAdapter', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports the token endpoint and Keycloak error without exposing client credentials', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: 'invalid_client', error_description: 'Invalid client credentials',
    }), { status: 401 })));
    const adapter = new KeycloakAdapter('https://login.konektag.eu/auth', 'konektag', 'frontend-konektag', 'directus-konektag', 'secret-value');

    await expect((adapter as any).getAdminToken()).rejects.toThrow(
      'Keycloak admin token request failed: 401 {"endpoint":"https://login.konektag.eu/auth/realms/konektag/protocol/openid-connect/token","error":"invalid_client","error_description":"Invalid client credentials"}',
    );
  });

  it('updates first and last name on the Keycloak user representation', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'admin-token', expires_in: 60 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'kc-id', username: 'ada', firstName: 'Old', attributes: { locale: ['fr'] } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = new KeycloakAdapter('https://login.example.invalid', 'konektag', 'frontend', 'admin', 'secret');

    await adapter.updateUserIdentity('kc-id', { firstName: 'Ada', lastName: 'Lovelace' });

    const request = fetchMock.mock.calls[2][1];
    expect(JSON.parse(String(request.body))).toMatchObject({
      username: 'ada', firstName: 'Ada', lastName: 'Lovelace', attributes: { locale: ['fr'] },
    });
  });
});
