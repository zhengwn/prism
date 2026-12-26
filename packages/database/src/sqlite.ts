import * as sqlite from 'node:sqlite';

// Node 26.11 renamed DatabaseSync. Node 24 and the current type declarations use the old name.
const binding: typeof sqlite & { Database?: typeof sqlite.DatabaseSync } = sqlite;
export const Database = binding.Database ?? sqlite.DatabaseSync;
export type Database = sqlite.DatabaseSync;
