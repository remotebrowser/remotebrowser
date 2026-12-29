import { sign, signatureMatches } from '../../auth/signing.js';

const CLIENT_ID_PREFIX = 'rbc_';

const MAX_CLIENT_ID_LENGTH = 2048;

const NOT_REGISTERED = 'This client is not registered. Remove the connection in your client, then add it again.';

const isRegisteredClientId = (clientId) => clientId.startsWith(CLIENT_ID_PREFIX);

const signedText = (payload) => `mcp-clients.${payload}`;

const createRegisteredClientId = ({ clientName, redirectUris }) => {
  const payload = Buffer.from(JSON.stringify({ clientName, redirectUris })).toString('base64url');
  const clientId = `${CLIENT_ID_PREFIX}${payload}.${sign(signedText(payload))}`;
  if (clientId.length > MAX_CLIENT_ID_LENGTH) return { error: 'The client name and redirect URIs are too long.' };
  return { data: clientId };
};

const readRegisteredClient = (clientId) => {
  const parts = clientId.slice(CLIENT_ID_PREFIX.length).split('.');
  if (parts.length !== 2) return { error: NOT_REGISTERED };
  const [payload, signature] = parts;
  if (!signatureMatches(signedText(payload), signature)) return { error: NOT_REGISTERED };
  return { data: JSON.parse(Buffer.from(payload, 'base64url').toString()) };
};

export { createRegisteredClientId, isRegisteredClientId, readRegisteredClient };
