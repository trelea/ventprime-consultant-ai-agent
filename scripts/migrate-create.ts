import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const name = process.argv[2];
if (!name) {
  console.error("Usage: npm run migrate:create -- <migration_name>");
  process.exit(1);
}

const safe = name.replace(/[^a-zA-Z0-9_-]/g, "_");
const timestamp = new Date()
  .toISOString()
  .replace(/[-:T.Z]/g, "")
  .slice(0, 14);
const fileName = `${timestamp}_${safe}.ts`;
const dir = join(process.cwd(), "src", "migrations");
mkdirSync(dir, { recursive: true });

const template = `import { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // TODO: implement migration
}

export async function down(db: Kysely<any>): Promise<void> {
  // TODO: implement rollback
}
`;

const filePath = join(dir, fileName);
writeFileSync(filePath, template, "utf8");
console.log(`Created migration: ${filePath}`);
