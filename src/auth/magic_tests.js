import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PGLITE_DATA_DIR = 'memory://';

const { inviteMessage, signInMessage } = await import('./magic.js');

const invite = (over = {}) =>
  inviteMessage({
    link: 'https://rb.example/continue?nonce=abc',
    origin: 'https://rb.example',
    inviterEmail: 'owner@example.com',
    workspaceName: 'Acme Corp',
    ...over
  });

test('the invite email names the inviter and the workspace', () => {
  const message = invite();
  assert.equal(message.subject, 'owner@example.com invited you to Acme Corp on Remote Browser');
  assert.match(message.text, /owner@example\.com invited you to join the Acme Corp workspace/);
  assert.match(message.text, /https:\/\/rb\.example\/continue\?nonce=abc/);
  assert.match(message.text, /expires in 5 minutes/);
  assert.match(message.text, /sign in at https:\/\/rb\.example\/signin/);
  assert.match(message.text, /Not expecting this\? You can ignore it\./);
  assert.doesNotMatch(message.text, /request/);

  assert.match(message.html, /owner@example\.com invited you to join the <strong>Acme Corp<\/strong>/);
  assert.match(message.html, /href="https:\/\/rb\.example\/continue\?nonce=abc"[^>]*>Join workspace</);
  assert.match(message.html, /href="https:\/\/rb\.example\/signin"/);
  assert.match(message.html, /Not expecting this\? You can ignore it\./);
  assert.doesNotMatch(message.html, /Didn't request this/);
});

test('the invite email escapes the workspace name and inviter in HTML', () => {
  const message = invite({ workspaceName: '<script>alert(1)</script>', inviterEmail: '<b>x</b>@example.com' });
  assert.doesNotMatch(message.html, /<script>/);
  assert.doesNotMatch(message.html, /<b>x<\/b>/);
  assert.match(message.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('the invite email keeps user-typed names on one line in plain text', () => {
  const message = invite({ workspaceName: 'Acme\r\nBcc: evil@example.com', inviterEmail: 'owner@example.com\n' });
  assert.doesNotMatch(message.subject, /[\r\n]/);
  assert.match(message.text, /^owner@example\.com  invited you to join the Acme Bcc: evil@example\.com workspace/);
});

test('the sign-in email keeps its own wording', () => {
  const message = signInMessage('https://rb.example/continue?nonce=abc');
  assert.equal(message.subject, 'Sign in to Remote Browser');
  assert.match(message.html, />Sign in</);
});
