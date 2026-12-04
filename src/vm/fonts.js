import { writeGuestFile } from './guest-file.js';

const GUEST_FONTS_FILE = '/etc/fonts/conf.d/99-remotebrowser.conf';

const DEBIAN_POOL = [
  ['Roboto', 'Roboto Condensed'],
  ['Open Sans', 'Open Sans Condensed'],
  ['Lato'],
  ['Cantarell'],
  ['Fira Code'],
  ['FreeSans'],
  ['FreeSerif'],
  ['FreeMono'],
  ['Hack'],
  ['JetBrains Mono', 'JetBrains Mono NL']
];

const POOLS = Object.freeze({
  'debian-13': DEBIAN_POOL,
  'ubuntu-26.04': [...DEBIAN_POOL, ['Ubuntu', 'Ubuntu Mono', 'Ubuntu Sans', 'Ubuntu Sans Mono']],
  'fedora-44': [
    ['Roboto', 'Roboto Mono'],
    ['Open Sans'],
    ['Lato'],
    ['Fira Code'],
    ['FreeSans'],
    ['FreeSerif'],
    ['FreeMono'],
    ['JetBrains Mono'],
    ['IBM Plex Sans', 'IBM Plex Sans Condensed', 'IBM Plex Mono'],
    ['Source Code Pro']
  ]
});

const listFamilies = (text, os) => {
  const items = text
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.replace(/^-/, '').trim());
  if (items.length === 0) {
    return null;
  }
  const named = (removal) =>
    new Set(
      items
        .filter((item) => item.startsWith('-') === removal)
        .map((item) => item.replace(/^-/, '').trim().toLowerCase())
    );
  const added = named(false);
  const removed = named(true);
  const has = (names) => (group) => group.some((family) => names.has(family.toLowerCase()));
  return POOLS[os].filter((group) => (added.size === 0 || has(added)(group)) && !has(removed)(group)).flat();
};

const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');

const fontsConfig = (tag, families) => `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <selectfont>
    <${tag}>
${families.map((family) => `      <pattern><patelt name="family"><string>${escapeXml(family)}</string></patelt></pattern>`).join('\n')}
    </${tag}>
  </selectfont>
</fontconfig>
`;

const poolRejectConfig = (os) => fontsConfig('rejectfont', POOLS[os].flat());

const writeGuestFonts = async ({ dir, fonts, os, connectQmp, attempts = 20 }) => {
  const families = listFamilies(fonts, os);
  if (!families) {
    return;
  }
  try {
    await writeGuestFile({
      dir,
      file: GUEST_FONTS_FILE,
      content: Buffer.from(fontsConfig('acceptfont', families)),
      connectQmp,
      attempts
    });
  } catch (error) {
    throw new Error(`unable to set the fonts: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error
    });
  }
};

export { GUEST_FONTS_FILE, POOLS, fontsConfig, listFamilies, poolRejectConfig, writeGuestFonts };
