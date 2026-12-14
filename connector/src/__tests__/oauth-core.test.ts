import { createHash } from 'node:crypto';

import {
  checkRegistration,
  clientFromMetadataDocument,
  clientName,
  grantId,
  grantIdOfRefreshToken,
  isAccessTokenShape,
  isAllowedRedirectUri,
  isCodeChallenge,
  isMetadataDocumentUrl,
  narrowScopes,
  parseScopes,
  accessToken,
  redirectLabel,
  redirectUriMatches,
  redirectWith,
  refreshToken,
  sameResource,
  verifyPkce,
} from '../oauth/core';

const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

describe('PKCE', () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';

  it('accepts the verifier its S256 challenge was made from', () => {
    expect(isCodeChallenge(challengeOf(verifier))).toBe(true);
    expect(verifyPkce(verifier, challengeOf(verifier))).toBe(true);
  });

  it('refuses another verifier, a short one, or none', () => {
    const challenge = challengeOf(verifier);
    expect(verifyPkce(`${verifier.slice(0, -1)}x`, challenge)).toBe(false);
    expect(verifyPkce('short', challengeOf('short'))).toBe(false);
    expect(verifyPkce(undefined, challenge)).toBe(false);
    // `plain` (the verifier as its own challenge) is never accepted.
    expect(verifyPkce(verifier, verifier)).toBe(false);
  });

  it('only takes 43-character base64url challenges', () => {
    expect(isCodeChallenge('abc')).toBe(false);
    expect(isCodeChallenge(`${challengeOf(verifier)}=`)).toBe(false);
    expect(isCodeChallenge(null)).toBe(false);
  });
});

describe('redirect URIs', () => {
  it('allows https, loopback http and app schemes', () => {
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(isAllowedRedirectUri('http://localhost:33418/callback')).toBe(true);
    expect(isAllowedRedirectUri('http://127.0.0.1:5000/cb')).toBe(true);
    expect(isAllowedRedirectUri('http://[::1]:5000/cb')).toBe(true);
    expect(isAllowedRedirectUri('cursor://anysphere.cursor-retrieval/oauth/callback')).toBe(true);
    expect(isAllowedRedirectUri('com.example.app:/oauth')).toBe(true);
  });

  it('refuses http elsewhere, fragments, credentials and dangerous schemes', () => {
    expect(isAllowedRedirectUri('http://evil.example/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://claude.ai/cb#x')).toBe(false);
    expect(isAllowedRedirectUri('https://user:pw@claude.ai/cb')).toBe(false);
    expect(isAllowedRedirectUri('javascript:alert(1)')).toBe(false);
    expect(isAllowedRedirectUri('data:text/html,hi')).toBe(false);
    expect(isAllowedRedirectUri('file:///etc/passwd')).toBe(false);
    expect(isAllowedRedirectUri('not a url')).toBe(false);
    expect(isAllowedRedirectUri(42)).toBe(false);
  });

  it('matches exactly, except a loopback port', () => {
    const registered = ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1/callback'];
    expect(redirectUriMatches(registered, 'https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(redirectUriMatches(registered, 'https://claude.ai/api/mcp/auth_callback/')).toBe(false);
    expect(redirectUriMatches(registered, 'https://claude.ai/api/mcp/auth_callback?x=1')).toBe(false);
    expect(redirectUriMatches(registered, 'http://127.0.0.1:49152/callback')).toBe(true);
    expect(redirectUriMatches(registered, 'http://127.0.0.1:49152/other')).toBe(false);
    expect(redirectUriMatches(registered, 'http://localhost:49152/callback')).toBe(false);
  });

  it('adds the answer to the redirect URI’s query, keeping what it had', () => {
    const url = new URL(redirectWith('https://app.example/cb?keep=1', { code: 'abc', state: 'xyz', iss: 'https://issuer.example', none: undefined }));
    expect(url.searchParams.get('keep')).toBe('1');
    expect(url.searchParams.get('code')).toBe('abc');
    expect(url.searchParams.get('state')).toBe('xyz');
    expect(url.searchParams.has('none')).toBe(false);
  });

  it('labels where it goes back to', () => {
    expect(redirectLabel('https://claude.ai/api/mcp/auth_callback')).toBe('claude.ai');
    expect(redirectLabel('http://127.0.0.1:5000/cb')).toBe('an app on this computer');
    expect(redirectLabel('cursor://anysphere/cb')).toBe('the cursor app');
  });
});

describe('scopes', () => {
  const ALL = ['budget.read', 'budget.write', 'budget.delete'] as const;

  it('asks for everything when none are named, for the person to narrow, and drops unknown ones', () => {
    expect(parseScopes(undefined)).toEqual([...ALL]);
    expect(parseScopes('')).toEqual([...ALL]);
    expect(parseScopes('budget.read offline_access')).toEqual(['budget.read']);
  });

  it('refuses a request for nothing it has', () => {
    expect(parseScopes('admin')).toBeNull();
    expect(parseScopes(7)).toBeNull();
  });

  it('always reads, and deletes only with writing', () => {
    expect(parseScopes('budget.write')).toEqual(['budget.read', 'budget.write']);
    expect(parseScopes('budget.read budget.delete')).toEqual(['budget.read']);
    expect(parseScopes('budget.delete budget.write budget.read')).toEqual([...ALL]);
    expect(narrowScopes(['budget.delete'], ALL)).toEqual(['budget.read']);
    expect(narrowScopes(['budget.write'], ALL)).toEqual(['budget.read', 'budget.write']);
  });

  it('never widens what was asked for', () => {
    expect(narrowScopes(['budget.read'], ['budget.read'])).toEqual(['budget.read']);
    expect(narrowScopes(['budget.read', 'budget.write'], ['budget.read'])).toEqual(['budget.read']);
    expect(narrowScopes(['budget.read', 'budget.write', 'budget.delete'], ['budget.read', 'budget.write'])).toEqual(['budget.read', 'budget.write']);
    expect(narrowScopes([], ['budget.read'])).toBeNull();
    expect(narrowScopes('budget.read', ['budget.read'])).toBeNull();
  });
});

describe('resource', () => {
  const mcp = new URL('https://mekhov-budget.web.app/mcp');
  it('is the MCP URL, one trailing slash and host case aside', () => {
    expect(sameResource('https://mekhov-budget.web.app/mcp', mcp)).toBe(true);
    expect(sameResource('https://mekhov-budget.web.app/mcp/', mcp)).toBe(true);
    expect(sameResource('https://MEKHOV-BUDGET.web.app/mcp', mcp)).toBe(true);
    expect(sameResource('https://mekhov-budget.web.app/', mcp)).toBe(false);
    expect(sameResource('https://mekhov-budget.web.app/mcp#x', mcp)).toBe(false);
    expect(sameResource('https://evil.example/mcp', mcp)).toBe(false);
  });
});

describe('client metadata documents', () => {
  const url = 'https://claude.ai/oauth/mcp-oauth-client-metadata';

  it('takes https URLs with a path on a named host', () => {
    expect(isMetadataDocumentUrl(url)).toBe(true);
    expect(isMetadataDocumentUrl('https://claude.ai')).toBe(false);
    expect(isMetadataDocumentUrl('https://claude.ai/')).toBe(false);
    expect(isMetadataDocumentUrl('http://claude.ai/meta')).toBe(false);
    expect(isMetadataDocumentUrl('https://169.254.169.254/computeMetadata')).toBe(false);
    expect(isMetadataDocumentUrl('https://localhost/meta')).toBe(false);
    expect(isMetadataDocumentUrl('https://metadata.google.internal/x')).toBe(false);
    expect(isMetadataDocumentUrl('https://claude.ai/a/../b')).toBe(false);
    expect(isMetadataDocumentUrl('https://claude.ai/meta#x')).toBe(false);
    expect(isMetadataDocumentUrl('mbc_abc')).toBe(false);
  });

  it('reads a public client whose client_id is its own URL', () => {
    const client = clientFromMetadataDocument({ client_id: url, client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }, url);
    expect(client).toEqual({
      clientId: url,
      name: 'Claude',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      authMethod: 'none',
      documentHost: 'claude.ai',
    });
  });

  it('refuses a document claiming another URL, bad redirects, or a confidential client', () => {
    const redirect = ['https://claude.ai/cb'];
    expect(clientFromMetadataDocument({ client_id: 'https://other.example/meta', redirect_uris: redirect }, url)).toBeNull();
    expect(clientFromMetadataDocument({ client_id: url, redirect_uris: ['http://evil.example/cb'] }, url)).toBeNull();
    expect(clientFromMetadataDocument({ client_id: url, redirect_uris: [] }, url)).toBeNull();
    expect(clientFromMetadataDocument({ client_id: url, redirect_uris: redirect, token_endpoint_auth_method: 'private_key_jwt' }, url)).toBeNull();
    expect(clientFromMetadataDocument({ client_id: url, redirect_uris: redirect, grant_types: ['client_credentials'] }, url)).toBeNull();
    expect(clientFromMetadataDocument([], url)).toBeNull();
  });

  it('names a client without a name by its host', () => {
    expect(clientFromMetadataDocument({ client_id: url, redirect_uris: ['https://claude.ai/cb'] }, url)?.name).toBe('claude.ai');
  });
});

describe('client names', () => {
  it('strips control and direction characters, and is never empty', () => {
    expect(clientName('  Claude‮  ', 'x')).toBe('Claude');
    expect(clientName('\u0000\u0007', 'fallback')).toBe('fallback');
    expect(clientName(5, 'fallback')).toBe('fallback');
    expect(clientName('a'.repeat(300), 'x')).toHaveLength(100);
  });
});

describe('registration (RFC 7591)', () => {
  it('takes a public client', () => {
    expect(checkRegistration({ client_name: 'Claude Code', redirect_uris: ['http://localhost:1234/callback'], token_endpoint_auth_method: 'none' })).toEqual({
      ok: true,
      name: 'Claude Code',
      redirectUris: ['http://localhost:1234/callback'],
      authMethod: 'none',
    });
  });

  it('is a confidential client (client_secret_basic) when it doesn’t say', () => {
    const reg = checkRegistration({ redirect_uris: ['https://app.example/cb'] });
    expect(reg.ok && reg.authMethod).toBe('client_secret_basic');
  });

  it('refuses bad redirect URIs and unsupported grants or auth methods', () => {
    expect(checkRegistration({ redirect_uris: ['http://evil.example/cb'] })).toMatchObject({ ok: false, error: 'invalid_redirect_uri' });
    expect(checkRegistration({})).toMatchObject({ ok: false, error: 'invalid_redirect_uri' });
    expect(checkRegistration({ redirect_uris: ['https://a.example/cb'], grant_types: ['implicit'] })).toMatchObject({ ok: false, error: 'invalid_client_metadata' });
    expect(checkRegistration({ redirect_uris: ['https://a.example/cb'], token_endpoint_auth_method: 'private_key_jwt' })).toMatchObject({
      ok: false,
      error: 'invalid_client_metadata',
    });
    expect(checkRegistration('nope')).toMatchObject({ ok: false });
  });
});

describe('tokens', () => {
  it('carries its grant in a refresh token, and nothing else passes for one', () => {
    const id = grantId();
    expect(id).not.toContain('_');
    const token = refreshToken(id);
    expect(grantIdOfRefreshToken(token)).toBe(id);
    expect(grantIdOfRefreshToken(token.replace('mbr_', 'mba_'))).toBeNull();
    expect(grantIdOfRefreshToken(`${token}x`)).toBeNull();
    expect(grantIdOfRefreshToken(42)).toBeNull();
  });

  it('tells an access token by its shape', () => {
    expect(isAccessTokenShape(accessToken())).toBe(true);
    expect(isAccessTokenShape(refreshToken(grantId()))).toBe(false);
    expect(isAccessTokenShape('mba_short')).toBe(false);
  });
});
