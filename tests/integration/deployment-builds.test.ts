import { createRequire } from 'node:module';
import { expect, test } from 'vitest';

const { deploymentBuilds } = createRequire(import.meta.url)('../../scripts/deployment-builds.mjs') as {
  deploymentBuilds(markdown: string): Set<string>;
};

for (const [format, newline] of [['LF', '\n'], ['CRLF', '\r\n']] as const) {
  const builds = (...lines: string[]) => deploymentBuilds(lines.join(newline));
  test(format + ' deployment comparison includes subsections and ends at a peer or ancestor', () => {
    for (const end of ['###', '##', '#']) {
      expect(builds('前言 aabbccd', '### 已装过 v0.9.1', '- **上一构建 `5301148`**',
        '#### 较早的构建', '- [bec1a73](https://example.invalid/abcdef0)', '- 构建 4615e11',
        end + ' 后续操作', 'cd8768b')).toEqual(new Set(['5301148', 'bec1a73', '4615e11']));
    }
  });

  test(format + ' deployment comparison requires visible, whole build IDs outside examples', () => {
    for (const example of [
      '`15301148`', '5301148a', '1**5301148**', '<!-- `5301148` -->', '<!--\n5301148\n-->',
      '[详情](https://example.invalid/5301148)', '`git show 5301148`', '    5301148',
      '```text\n5301148\n```', '~~~\n5301148\n~~~',
    ]) {
      const result = builds('### 已装过 v0.9.1', '', ...example.split('\n'), '', '- `bec1a73`');
      expect(result.has('5301148'), example).toBe(false);
      expect(result.has('bec1a73'), example).toBe(true);
    }
  });

  test(format + ' visible line breaks separate complete IDs and never join fragments', () => {
    for (const separator of ['  ' + newline + '  ', '\\' + newline + '  ', '<br>', '<br />', '<BR/>']) {
      const listing = (left: string, right: string) =>
        builds('### 已装过 v0.9.1', '', '- ' + left + separator + right);
      expect(listing('530', '1148'), separator).toEqual(new Set());
      expect(listing('`5301148`', '`bec1a73`'), separator).toEqual(new Set(['5301148', 'bec1a73']));
    }
  });
}
