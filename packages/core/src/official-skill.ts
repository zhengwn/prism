import { readFileSync } from 'node:fs';
import { officialSkill } from '@prism/contracts';

// One trusted, packaged file for MCP initialization, tool reads and Web downloads.
// Only the two single-line frontmatter fields used by this file are accepted.
export const officialSkillFile = readFileSync(new URL('../skills/prism/SKILL.md', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n');
const header = /^---\nname: ([a-z0-9-]+)\ndescription: (.+)\n---\n\n/.exec(officialSkillFile);
if (header?.[1] !== officialSkill.skillId || !header[2]) {
  throw new Error('Invalid bundled Prism SKILL.md');
}

export const officialSkillInfo = Object.freeze({ ...officialSkill, name: header[1], description: header[2] });
export const officialSkillBody = officialSkillFile.slice(header[0].length).trim();
if (!officialSkillBody) throw new Error('Empty bundled Prism SKILL.md');
