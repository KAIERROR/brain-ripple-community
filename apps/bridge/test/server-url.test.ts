import { describe, expect, it } from 'vitest';
import { serverOrigins } from '../src/server-url.ts';

describe('Bridge server URL', () => {
  it('local development keeps the old defaults', () => {
    const { api, web } = serverOrigins('http://localhost:4310', undefined);
    expect([api.origin, web.origin]).toEqual(['http://localhost:4310', 'http://localhost:5173']);
    expect(serverOrigins('http://127.0.0.1:4311', undefined, '5184').web.origin).toBe('http://localhost:5184');
  });

  it('a deployment: https, and the web app on the same origin unless --web says otherwise', () => {
    const { api, web } = serverOrigins('https://brain.bell-tech.com', undefined);
    expect([api.origin, web.origin]).toEqual(['https://brain.bell-tech.com', 'https://brain.bell-tech.com']);
    expect(serverOrigins('https://brain.bell-tech.com/', undefined).api.origin).toBe('https://brain.bell-tech.com');
    expect(serverOrigins('https://api.example.com', 'https://app.example.com').web.origin).toBe('https://app.example.com');
  });

  it('refuses plain http to another machine, other schemes, and anything beyond an origin', () => {
    for (const bad of ['http://brain.bell-tech.com', 'http://10.0.0.5:4310', 'ws://localhost:4310', 'ftp://brain.bell-tech.com',
      'https://user:pw@brain.bell-tech.com', 'https://brain.bell-tech.com/api', 'https://brain.bell-tech.com?x=1',
      'https://brain.bell-tech.com#a', ' https://brain.bell-tech.com', 'brain.bell-tech.com', '']) {
      expect(() => serverOrigins(bad, undefined), bad).toThrow(/--api/);
    }
    expect(() => serverOrigins('https://brain.bell-tech.com', 'http://brain.bell-tech.com')).toThrow(/--web/);
  });

  it('API and web app are both local or both on a server', () => {
    expect(() => serverOrigins('https://brain.bell-tech.com', 'http://localhost:5173')).toThrow(/同在/);
    expect(() => serverOrigins('http://localhost:4310', 'https://brain.bell-tech.com')).toThrow(/同在/);
  });
});
