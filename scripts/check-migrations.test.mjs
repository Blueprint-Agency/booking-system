import assert from 'node:assert/strict'
import { test } from 'node:test'
import { problems, toCheck } from './check-migrations.mjs'

const breaks = sql => problems(sql).map(p => p.breaks)

test('what only adds passes', () => {
  assert.deepEqual(
    breaks(`
      CREATE TABLE "notes" ("id" uuid PRIMARY KEY NOT NULL, "body" text NOT NULL);
      --> statement-breakpoint
      ALTER TABLE "notes" ADD CONSTRAINT "notes_fk" FOREIGN KEY ("id") REFERENCES "clients"("id") ON DELETE cascade;
      ALTER TABLE "clients" ADD COLUMN "nickname" text;
      ALTER TABLE "clients" ADD COLUMN "vip" boolean DEFAULT false NOT NULL, ADD COLUMN "score" numeric(10, 2);
      ALTER TABLE "clients" ALTER COLUMN "phone" DROP NOT NULL;
      ALTER TABLE "clients" ALTER COLUMN "vip" SET DEFAULT true;
      ALTER TYPE "status" ADD VALUE 'paused';
      CREATE INDEX "clients_nickname_idx" ON "clients" ("nickname");
      UPDATE "clients" SET "nickname" = "name";
    `),
    [],
  )
})

for (const [sql, what] of [
  ['DROP TABLE "clients" CASCADE;', 'drops a table'],
  ['drop table if exists public.clients;', 'drops a table'],
  ['CREATE TABLE "notes" ("id" uuid);\nDROP TABLE "notes", "clients";', 'drops a table'],
  ['DROP INDEX "clients_email_unique";', 'drops an index'],
  ['ALTER TABLE "clients" DROP CONSTRAINT "clients_phone_check";', 'drops a constraint'],
  ['DROP POLICY tenant_isolation ON clients;', 'drops a policy or trigger'],
  ['DROP TRIGGER IF EXISTS touch ON clients;', 'drops a policy or trigger'],
  ['REVOKE SELECT ON clients FROM booking_app;', 'takes a permission away'],
  ['ALTER TABLE "clients" SET SCHEMA old;', 'moves a table to another schema'],
  ["DO $$ BEGIN EXECUTE 'DROP TABLE clients'; END $$;", 'drops a table'],
  ["DO $$ BEGIN EXECUTE format('ALTER TABLE clients DROP COLUMN %I', c); END $$;", 'drops a column'],
  ['DROP TYPE "status";', 'drops a view, type, function or schema'],
  ['TRUNCATE clients;', 'empties a table'],
  ['DELETE FROM "clients" WHERE false;', 'deletes rows'],
  ['ALTER TYPE "status" RENAME VALUE \'a\' TO \'b\';', 'renames a type'],
  ['ALTER TABLE "clients" DROP COLUMN "phone";', 'drops a column'],
  ['ALTER TABLE "clients" DROP COLUMN IF EXISTS phone;', 'drops a column'],
  ['ALTER TABLE clients DROP phone;', 'drops a column'],
  ['ALTER TABLE "clients" RENAME COLUMN "phone" TO "mobile";', 'renames a table or column'],
  ['ALTER TABLE "clients" RENAME TO "members";', 'renames a table or column'],
  ['ALTER TABLE "clients" ALTER COLUMN "phone" SET DATA TYPE integer USING phone::integer;', 'changes a column’s type'],
  ['ALTER TABLE clients ALTER phone TYPE integer;', 'changes a column’s type'],
  ['ALTER TABLE "clients" ALTER COLUMN "phone" SET NOT NULL;', 'makes a column required'],
  ['ALTER TABLE "clients" ALTER COLUMN "phone" DROP DEFAULT;', 'takes a column’s default away'],
  ['ALTER TABLE "clients" ADD COLUMN "code" text NOT NULL;', 'adds a required column with no default'],
  ['ALTER TABLE "clients" ADD COLUMN "a" text DEFAULT \'x\' NOT NULL, ADD COLUMN "b" text NOT NULL;', 'adds a required column with no default'],
  ['DO $$ BEGIN ALTER TABLE "clients" DROP COLUMN "phone"; END $$;', 'drops a column'],
]) {
  test(`refused: ${sql}`, () => assert.deepEqual(breaks(sql), [what]))
}

test('a table made in the same migration may be changed, as nothing running reads it', () => {
  assert.deepEqual(
    breaks('CREATE TABLE "notes" ("id" uuid);\nALTER TABLE "notes" ALTER COLUMN "id" SET NOT NULL;\nDROP TABLE "public"."notes";'),
    [],
  )
})

test('what a new table or function is always given is not something taken away', () => {
  assert.deepEqual(
    breaks(`
      CREATE TABLE "notes" ("id" uuid);
      DROP POLICY IF EXISTS "tenant_isolation" ON "notes";
      REVOKE ALL ON FUNCTION note_count() FROM PUBLIC;
    `),
    [],
  )
})

test('words in a comment or a string are not statements', () => {
  assert.deepEqual(breaks(`-- DROP TABLE "clients";\n/* TRUNCATE clients; */\nUPDATE notes SET body = 'it''s: DROP TABLE clients;';`), [])
})

test('a reason above the statement lets that one through, and no other', () => {
  const sql = [
    '-- approved-breaking: nothing has read this column since 0170, live since May',
    'ALTER TABLE "clients" DROP COLUMN "phone";',
    'ALTER TABLE "clients" DROP COLUMN "email";',
  ].join('\n')
  assert.deepEqual(problems(sql), [{ line: 3, breaks: 'drops a column' }])
})

test('an approval that gives no reason is not one', () => {
  assert.match(breaks('-- approved-breaking: ok\nDROP TABLE "clients";')[0], /gives no reason/)
})

test('only migrations from the first checked one on, and only SQL files', () => {
  assert.deepEqual(toCheck(['0162_a.sql', '0164_c.sql', '0163_b.sql', 'README.md', 'meta'], 163), ['0163_b.sql', '0164_c.sql'])
})
