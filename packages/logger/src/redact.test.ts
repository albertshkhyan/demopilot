import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { REDACTED, findSecrets, redactString, redactValue } from './redact.js';

// Test fixtures are assembled at runtime so the repository itself never contains
// strings that look like real credentials (keeps secret scanners quiet).
const fake = {
  github: 'ghp' + '_' + 'a'.repeat(36),
  anthropic: 'sk-ant-' + 'api03-' + 'b'.repeat(30),
  openai: 'sk-' + 'proj-' + 'c'.repeat(40),
  aws: 'AKIA' + 'ABCDEFGHIJKLMNOP',
  jwt: 'eyJ' + 'hbGciOiJIUzI1' + '.eyJ' + 'zdWIiOiIxMjM0' + '.' + 'd'.repeat(20),
};

describe('redactString', () => {
  it.each(Object.entries(fake))('redacts %s tokens', (_name, token) => {
    const out = redactString(`value=${token} trailing`);
    expect(out).not.toContain(token);
    expect(out).toContain(REDACTED);
  });

  it('redacts PEM private key blocks', () => {
    const marker = 'RSA PRIVATE ' + 'KEY-----';
    const pem = `-----BEGIN ${marker}\nMIIabc\n-----END ${marker}`;
    expect(redactString(`key: ${pem}`)).toBe(`key: ${REDACTED}`);
  });

  it('redacts credentials embedded in URLs', () => {
    expect(redactString('postgres://admin:hunter22@db:5432/app')).toBe(
      `postgres://admin:${REDACTED}@db:5432/app`,
    );
  });

  it('redacts sensitive KEY=value assignments', () => {
    expect(redactString('DATABASE_PASSWORD=correcthorse')).toBe(`DATABASE_PASSWORD=${REDACTED}`);
    expect(redactString('"apiKey": "abcd1234"')).toBe(`"apiKey": "${REDACTED}"`);
  });

  it('keeps the bearer prefix but removes the token', () => {
    const header = 'Authorization: Bearer ' + 'abcdefghij' + 'klmnopqrstu';
    expect(redactString(header)).toBe(`Authorization: Bearer ${REDACTED}`);
  });

  it('masks the home directory', () => {
    expect(redactString(`${homedir()}/projects/app`)).toBe('~/projects/app');
    expect(redactString(`${homedir()}/x`, { maskHomeDir: false })).toBe(`${homedir()}/x`);
  });

  it('leaves ordinary text alone', () => {
    const text = 'Server listening on http://localhost:3000 (pid 1234)';
    expect(redactString(text)).toBe(text);
  });
});

describe('redactValue', () => {
  it('replaces values under sensitive keys and recurses', () => {
    const out = redactValue({
      user: 'demo',
      password: 'x',
      nested: { apiKey: 'y', list: [`t ${fake.github}`] },
    });
    expect(out).toEqual({
      user: 'demo',
      password: REDACTED,
      nested: { apiKey: REDACTED, list: [`t ${REDACTED}`] },
    });
  });

  it('serialises errors without stack traces', () => {
    expect(redactValue(new Error(`boom ${fake.aws}`))).toEqual({
      name: 'Error',
      message: `boom ${REDACTED}`,
    });
  });
});

describe('findSecrets', () => {
  it('reports pattern names without returning secret values', () => {
    const findings = findSecrets(`a ${fake.github} b ${fake.aws}`);
    expect(findings.map((f) => f.name).sort()).toEqual(['aws-access-key-id', 'github-token']);
  });
});
