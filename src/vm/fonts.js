import { writeGuestFile } from './guest-file.js';

const GUEST_FONTS_FILE = '/etc/fonts/conf.d/99-remotebrowser.conf';

const hiddenFamilies = (fonts) =>
  fonts
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.startsWith('-'))
    .map((item) => item.slice(1).trim())
    .filter(Boolean);

const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const rejectConfig = (families) => `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <selectfont>
    <rejectfont>
${families.map((family) => `      <pattern><patelt name="family"><string>${escapeXml(family)}</string></patelt></pattern>`).join('\n')}
    </rejectfont>
  </selectfont>
</fontconfig>
`;

const writeGuestFonts = async ({ dir, fonts, connectQmp, attempts = 20 }) => {
  const families = hiddenFamilies(fonts);
  if (families.length === 0) {
    return;
  }
  try {
    await writeGuestFile({
      dir,
      file: GUEST_FONTS_FILE,
      content: Buffer.from(rejectConfig(families)),
      connectQmp,
      attempts
    });
  } catch (error) {
    throw new Error(`unable to set the fonts: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error
    });
  }
};

export { GUEST_FONTS_FILE, hiddenFamilies, rejectConfig, writeGuestFonts };
