import { createHash, randomBytes } from 'node:crypto';
import { writeGuestFile } from './guest-file.js';

const GUEST_FONTS_FILE = '/etc/fonts/conf.d/99-remotebrowser.conf';

const DEBIAN_POOL = [
  ['Roboto', 'Roboto Condensed'],
  ['Open Sans', 'Open Sans Condensed'],
  ['Lato'],
  ['Cantarell'],
  ['Fira Code'],
  ['FreeSans', 'FreeSerif', 'FreeMono'],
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
    ['Cantarell'],
    ['Fira Code'],
    ['FreeSans', 'FreeSerif', 'FreeMono'],
    ['JetBrains Mono'],
    ['IBM Plex Sans', 'IBM Plex Mono'],
    ['Source Code Pro']
  ]
});

const newFontSeed = () => randomBytes(8).toString('hex');

const seededRandom = (seed) => {
  let state = createHash('sha256').update(seed).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const pickFonts = (seed, os) => {
  const pool = POOLS[os];
  if (!pool) {
    throw new Error(`No font pool for ${os}`);
  }
  const random = seededRandom(seed);
  const order = [...pool];
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const count = Math.max(1, Math.round(pool.length * (0.25 + random() * 0.35)));
  return { kept: order.slice(0, count).flat(), rejected: order.slice(count).flat() };
};

const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');

const fontsConfig = (rejected) => `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <selectfont>
    <rejectfont>
${rejected.map((family) => `      <pattern><patelt name="family"><string>${escapeXml(family)}</string></patelt></pattern>`).join('\n')}
    </rejectfont>
  </selectfont>
</fontconfig>
`;

const writeGuestFonts = async ({ dir, seed, os, connectQmp, attempts = 20 }) => {
  try {
    await writeGuestFile({
      dir,
      file: GUEST_FONTS_FILE,
      content: Buffer.from(fontsConfig(pickFonts(seed, os).rejected)),
      connectQmp,
      attempts
    });
  } catch (error) {
    throw new Error(`unable to set the fonts: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error
    });
  }
};

export { GUEST_FONTS_FILE, POOLS, fontsConfig, newFontSeed, pickFonts, writeGuestFonts };
