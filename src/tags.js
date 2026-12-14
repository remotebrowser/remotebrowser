const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,31}$/;

const parseTag = (value) => (typeof value === 'string' && TAG_PATTERN.test(value) ? value.toLowerCase() : null);

const readTags = (value) => {
  if (!Array.isArray(value) || value.length > 10) {
    return { error: { status: 400, message: 'Enter up to 10 tags.' } };
  }
  const tags = new Set();
  for (const tag of value) {
    const parsed = parseTag(tag);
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

const readTagField = (value) =>
  readTags(
    typeof value === 'string'
      ? value
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean)
      : []
  );

export { parseTag, readTags, readTagField };
