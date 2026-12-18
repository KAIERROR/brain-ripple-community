import type { Page } from '@playwright/test';

/** Everything this site keeps in the browser, as one text: both storages, cookies a page can read, IndexedDB, caches. */
export const stored = (page: Page) => page.evaluate(async () => {
  const kept: unknown[] = [Object.entries(localStorage), Object.entries(sessionStorage), document.cookie];
  for (const { name } of await indexedDB.databases()) {
    if (!name) continue;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open(name);
      opening.onsuccess = () => { resolve(opening.result); };
      opening.onerror = () => { reject(new Error('cannot open ' + name)); };
    });
    for (const store of db.objectStoreNames) {
      kept.push(await new Promise<unknown>((resolve, reject) => {
        const reading = db.transaction(store).objectStore(store).getAll();
        reading.onsuccess = () => { resolve(reading.result); };
        reading.onerror = () => { reject(new Error('cannot read ' + store)); };
      }));
    }
    db.close();
  }
  for (const name of await caches.keys()) {
    const cache = await caches.open(name);
    for (const key of await cache.keys()) kept.push(key.url, await (await cache.match(key))?.text());
  }
  return JSON.stringify(kept) + ' workers:' + String((await navigator.serviceWorker.getRegistrations()).length);
});
