const TAG_SOURCE = '[A-Za-z0-9][A-Za-z0-9_.:\\-]{0,31}';

const TAG_PATTERN = new RegExp(`^${TAG_SOURCE}$`);

const TAG_HINT = 'Use 1 to 32 ASCII letters, digits, or - _ . : per tag. Start with a letter or digit.';

const parseTag = (value) => (typeof value === 'string' && TAG_PATTERN.test(value) ? value.toLowerCase() : null);

const readTags = (value) => {
  if (!Array.isArray(value) || value.length > 10) {
    return { error: { status: 400, message: 'Enter up to 10 tags.' } };
  }
  const tags = new Set();
  for (const tag of value) {
    const parsed = parseTag(tag);
    if (parsed?.startsWith('status:')) {
      return { error: { status: 400, message: 'A tag cannot start with status:.' } };
    }
    if (parsed === null) {
      return {
        error: {
          status: 400,
          message: 'Use 1 to 32 ASCII letters, digits, or - _ . : per tag. Start each tag with a letter or digit.'
        }
      };
    }
    tags.add(parsed);
  }
  return { data: [...tags] };
};

const readTagField = (values) => {
  if (values.length === 0) return { data: [] };
  if (values.length > 1 || typeof values[0] !== 'string') {
    return { error: { status: 400, message: 'Send the tags as one text field.' } };
  }
  return readTags(
    values[0]
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean)
  );
};

export { TAG_SOURCE, TAG_HINT, parseTag, readTags, readTagField };
