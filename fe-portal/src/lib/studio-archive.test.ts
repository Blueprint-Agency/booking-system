import test from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { ArchiveFileError, readStudioArchive } from "./studio-archive";

/** A zip of `entries`, as the backend's packer lays one out. Checksums are left zero: nothing here reads them. */
function zip(entries: Record<string, string>, { stored = false, comment = "" } = {}): Blob {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.from(text);
    const data = stored ? raw : deflateRawSync(raw);
    const nameBytes = Buffer.from(name);
    // An extra field in the local header only, so its length must be read from there.
    const extra = Buffer.alloc(4);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(stored ? 0 : 8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    files.push(local, nameBytes, extra, data);
    directory.push(entry, nameBytes);
    offset += local.length + nameBytes.length + extra.length + data.length;
  }
  const directoryBytes = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(directoryBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return new Blob([new Uint8Array(Buffer.concat([...files, directoryBytes, end, Buffer.from(comment)]))]);
}

const manifest = {
  version: 1,
  exportedAt: "2026-09-05T01:00:00.000Z",
  tenant: { id: "x", slug: "northwind", name: "Northwind Studio", timezone: "Asia/Singapore" },
  tables: ["clients"],
  counts: { clients: 12, staff_users: 3 },
};
const archive = (over: object = {}) => ({
  "tables/clients.json": "[]",
  "manifest.json": JSON.stringify({ ...manifest, ...over }),
});
const refusedAs = (pattern: RegExp) => (err: unknown) =>
  err instanceof ArchiveFileError && pattern.test(err.message);

test("SUP-50 an archive says whose studio it is, wherever the manifest sits in the zip", async () => {
  const expected = {
    name: "Northwind Studio",
    slug: "northwind",
    timezone: "Asia/Singapore",
    slugFixed: false,
    exportedAt: "2026-09-05T01:00:00.000Z",
    members: 12,
    staff: 3,
  };
  assert.deepEqual(await readStudioArchive(zip(archive())), expected);
  assert.deepEqual(await readStudioArchive(zip(archive(), { stored: true })), expected);
  assert.deepEqual(await readStudioArchive(zip(archive(), { comment: "made by hand" })), expected);
});

test("SUP-50 an archive built outside the platform keeps its address", async () => {
  assert.equal((await readStudioArchive(zip(archive({ ensureAccounts: true })))).slugFixed, true);
});

test("SUP-50 an archive that names no zone leaves it to the operator", async () => {
  const { slug, name } = manifest.tenant;
  assert.equal((await readStudioArchive(zip(archive({ tenant: { slug, name } })))).timezone, "");
});

test("SUP-50 a file that is not a studio archive is refused before a studio is made", async () => {
  await assert.rejects(readStudioArchive(new Blob(["hello"])), refusedAs(/not a zip/));
  await assert.rejects(readStudioArchive(new Blob([])), refusedAs(/not a zip/));
  await assert.rejects(readStudioArchive(zip({ "photo.txt": "x" })), refusedAs(/not a studio archive/));
  await assert.rejects(readStudioArchive(zip({ "manifest.json": "{" })), refusedAs(/not a studio archive/));
  await assert.rejects(readStudioArchive(zip({ "manifest.json": "null" })), refusedAs(/not a studio archive/));
  await assert.rejects(readStudioArchive(zip(archive({ kind: "member" }))), refusedAs(/one member/));
  await assert.rejects(readStudioArchive(zip(archive({ version: 2 }))), refusedAs(/different version/));
});

test("SUP-50 a file too big for the import is refused without being read", async () => {
  const huge = { size: 1024 ** 3 + 1, slice: () => assert.fail("the file was read") } as unknown as Blob;
  await assert.rejects(readStudioArchive(huge), refusedAs(/over 1 GB/));
});

test("SUP-50 a zip cut short is refused", async () => {
  const whole = zip(archive());
  await assert.rejects(readStudioArchive(whole.slice(40)), ArchiveFileError);
  await assert.rejects(readStudioArchive(whole.slice(0, whole.size - 30)), ArchiveFileError);
});
