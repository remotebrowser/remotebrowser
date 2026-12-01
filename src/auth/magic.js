import { consola } from 'consola/basic';
import { config } from '../config.js';
import { createNonce, parseNonce } from './nonce.js';
import { recordSigninCode, consumeSigninCode } from '../models/users.js';
import { sendMail } from '../mailer.js';
import { eta } from '../render.js';

// Without a mail transport (a configured SMTP server) there is no way to
// deliver sign-in links, so they are printed to the server console instead.
// The latest code per email is remembered so the dev-only route (and the
// e2e suite) can read it back.
const devCodes = new Map();

// Names typed by other users must not add lines to a plain-text email.
const oneLine = (value) => String(value).replace(/[\r\n]+/g, ' ');

const signInMessage = (link) => ({
  subject: 'Sign in to Remote Browser',
  text: `Click below to sign in to your Remote Browser account (valid for 5 minutes):\n\n${link}\n\nDidn't request this? Safely ignore this email.`,
  html: eta.render('email/signin', { link })
});

const inviteMessage = ({ link, origin, inviterEmail, workspaceName }) => {
  const inviter = oneLine(inviterEmail);
  const workspace = oneLine(workspaceName);
  const signinUrl = `${origin}/signin`;
  return {
    subject: `${inviter} invited you to ${workspace} on Remote Browser`,
    text:
      `${inviter} invited you to join the ${workspace} workspace on Remote Browser.\n\n` +
      `Join workspace:\n${link}\n\n` +
      `This link expires in 5 minutes. After that, sign in at ${signinUrl} with this email address. ` +
      `The invite will still be waiting for you.\n\nNot expecting this? You can ignore it.`,
    html: eta.render('email/invite', { link, signinUrl, inviterEmail, workspaceName })
  };
};

// Sign-in and invite emails carry the same kind of one-time link; only the
// message around it differs.
const sendLink = async (email, continueUrl, buildMessage) => {
  const normalized = email.toLowerCase();
  const { token, expires, nonce } = createNonce(normalized);
  const stored = await recordSigninCode({ token, email: normalized, expires });
  if (stored.error) {
    consola.error('recordSigninCode failed:', stored.error);
    return { error: stored.error };
  }
  const link = `${continueUrl}?nonce=${nonce}`;
  const message = buildMessage(link);
  const delivered = config.mailConfigured;
  if (delivered) {
    const sent = await sendMail({ to: normalized, ...message });
    if (sent.error) {
      return { error: sent.error };
    }
  } else {
    devCodes.set(normalized, nonce);
    consola.info(`Email to ${normalized} ("${message.subject}"), follow this link: ${link}`);
  }
  return { data: { link, delivered } };
};

const sendSignInLink = (email, continueUrl) => sendLink(email, continueUrl, signInMessage);

const sendInviteLink = (email, { origin, inviterEmail, workspaceName }) =>
  sendLink(email, `${origin}/continue`, (link) => inviteMessage({ link, origin, inviterEmail, workspaceName }));

const signInWithEmailLink = async (email, nonce) => {
  const normalized = email.toLowerCase();
  const parsed = parseNonce(normalized, nonce);
  if (!parsed) return { error: 'INVALID_NONCE' };
  const consumed = await consumeSigninCode({ token: parsed.token, email: normalized });
  if (consumed.error) return { error: consumed.error };
  return { data: { email: consumed.data.email } };
};

const latestSignInCode = (email) => devCodes.get(email.toLowerCase()) || null;

export { sendSignInLink, sendInviteLink, signInMessage, inviteMessage, signInWithEmailLink, latestSignInCode };
