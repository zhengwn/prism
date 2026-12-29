import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import type { LibraryPage } from '../../packages/contracts/dist/index.js';
import { Documents, OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Library = {
  url: string;
  add: (title: string, markdown: string) => LibraryPage;
  read: (id: string) => LibraryPage;
};

export const test = base.extend<{ library: Library }>({
  library: async ({ context }, use) => {
    const storage = openMemoryStorage();
    const app = buildApp({ storage, webRoot: resolve('apps/web/dist') });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const auth = new OwnerAuth(storage.auth);
      const session = await auth.authenticate('setup', {
        username: 'tester', password: randomUUID(), code: auth.issueCode('setup'),
      });
      if (typeof session === 'string') throw new Error('Fixture setup failed');
      await context.addCookies([{ name: 'prism_test_session', value: session.token, url }]);
      const owner = storage.auth.owner()!.id;
      const docs = new Documents(storage.documents);
      await use({
        url, read: id => docs.read(owner, id),
        add: (title, markdown) => docs.write(owner, null, { title, markdown, baseVersion: 0, requestId: randomUUID() }),
      });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const visual = (page: Page) => page.getByRole('region', { name: '可视化正文', exact: true });
export const editable = '[contenteditable="plaintext-only"]';
export const leaf = (page: Page, tag: string, text: string) =>
  visual(page).locator(tag + ' ' + editable).filter({ hasText: text });

export async function edit(page: Page, library: Library, doc: LibraryPage) {
  await page.goto(library.url + '/#doc/' + doc.id);
  await button(page, '编辑').click();
  await expect(visual(page)).toBeVisible();
}
