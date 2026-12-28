const MAX_CLIENT_NAME_LENGTH = 100;
const CONTROL_CHARACTERS = /\p{Cc}/gu;

export const cleanClientName = (value) => {
  if (typeof value !== 'string') return null;
  return value.replace(CONTROL_CHARACTERS, '').trim().slice(0, MAX_CLIENT_NAME_LENGTH) || null;
};
