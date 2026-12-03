import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactUrl } from '../src/redact.ts';

test('AC-18: user and password are removed from http://admin:s3cret@192.0.2.10:8083/', () => {
  const result = redactUrl('http://admin:s3cret@192.0.2.10:8083/');
  assert.ok(!result.includes('admin'), `result must not contain the user: ${result}`);
  assert.ok(!result.includes('s3cret'), `result must not contain the password: ${result}`);
  const url = new URL(result);
  assert.equal(url.protocol, 'http:');
  assert.equal(url.hostname, '192.0.2.10');
  assert.equal(url.port, '8083');
  assert.equal(url.pathname, '/');
});

test('AC-18: user info is removed while host, path and query are kept', () => {
  const result = redactUrl('https://sync-user:pw-Redact-91@adguard-sync.example.com/sub/path?x=1');
  assert.ok(!result.includes('sync-user'), `result must not contain the user: ${result}`);
  assert.ok(!result.includes('pw-Redact-91'), `result must not contain the password: ${result}`);
  const url = new URL(result);
  assert.equal(url.protocol, 'https:');
  assert.equal(url.host, 'adguard-sync.example.com');
  assert.equal(url.pathname, '/sub/path');
  assert.equal(url.search, '?x=1');
});

test('AC-18: a user without password is removed as well', () => {
  const result = redactUrl('http://lonely-user@192.168.1.3:8083');
  assert.ok(!result.includes('lonely-user'), `result must not contain the user: ${result}`);
  assert.equal(new URL(result).host, '192.168.1.3:8083');
});

for (const url of [
  'https://adguard.example.com',
  'http://192.168.1.3:8083',
  'https://adguard.example.com/control/status',
  'http://192.0.2.10:8083/',
]) {
  test(`AC-18: ${url} without user info is unchanged`, () => {
    assert.equal(redactUrl(url), url);
  });
}
