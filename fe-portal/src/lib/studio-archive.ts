/**
 * What a studio archive says about itself, read in the browser before the file
 * goes anywhere.
 *
 * "New studio from archive" has to create the studio first and restore into it
 * second, so it needs the archive's name, address and time zone up front. All
 * three are in `manifest.json` at the root of the zip. Only that entry is read,
 * by slicing the file, so a large archive is never loaded into memory here. The
 * restore itself still checks the whole file on the server.
 */

/** The archive format this portal knows; the backend's `ARCHIVE_VERSION`. */
const ARCHIVE_VERSION = 1;

export interface StudioArchiveInfo {
  name: string;
  slug: string;
  /** The zone the archive's times were written on, or "" from one that names none. */
  timezone: string;
  /**
   * True for an archive built outside the platform (the Mindbody transform).
   * Its email links name one address, and the import refuses a studio on any
   * other, so the address cannot be changed.
   */
  slugFixed: boolean;
  exportedAt: string | null;
  members: number;
  staff: number;
}

/** A file that is not a studio archive, in words for the operator. */
export class ArchiveFileError extends Error {}

const NOT_A_ZIP = "That file is not a zip archive.";
const NOT_AN_EXPORT = "This zip has no readable manifest.json, so it is not a studio archive.";

/** The largest archive the import takes; the backend's `MAX_ARCHIVE_BYTES`. */
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

export async function readStudioArchive(file: Blob): Promise<StudioArchiveInfo> {
  if (file.size > MAX_ARCHIVE_BYTES) throw new ArchiveFileError("That file is over 1 GB, the most an archive can be.");
  const text = await readZipEntry(file, "manifest.json");
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ArchiveFileError(NOT_AN_EXPORT);
  }

  // Refused here as well as by the import: by then the studio would exist.
  if (manifest?.kind === "member") {
    throw new ArchiveFileError("This is one member’s data export, not a studio archive.");
  }
  const tenant = manifest?.tenant as Record<string, unknown> | undefined;
  if (typeof tenant?.slug !== "string" || typeof tenant.name !== "string") {
    throw new ArchiveFileError(NOT_AN_EXPORT);
  }
  if (manifest.version !== ARCHIVE_VERSION) {
    throw new ArchiveFileError("This archive was written by a different version of the platform.");
  }

  const counts = (manifest.counts ?? {}) as Record<string, unknown>;
  const count = (table: string) => (typeof counts[table] === "number" ? counts[table] : 0);
  return {
    name: tenant.name,
    slug: tenant.slug,
    timezone: typeof tenant.timezone === "string" ? tenant.timezone : "",
    slugFixed: manifest.ensureAccounts === true,
    exportedAt: typeof manifest.exportedAt === "string" ? manifest.exportedAt : null,
    members: count("clients"),
    staff: count("staff_users"),
  };
}

const END_RECORD = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
/** The end record is 22 bytes plus a comment of at most 65,535. */
const END_RECORD_REACH = 22 + 0xffff;

async function view(file: Blob, start: number, end: number): Promise<DataView> {
  return new DataView(await file.slice(start, end).arrayBuffer());
}

/** One named entry of a zip, as text. */
async function readZipEntry(file: Blob, wanted: string): Promise<string> {
  try {
    // A zip is read from its end: the end record says where the directory is,
    // and the directory says where each entry is.
    const tail = await view(file, Math.max(0, file.size - END_RECORD_REACH), file.size);
    let end = tail.byteLength - 22;
    while (end >= 0 && tail.getUint32(end, true) !== END_RECORD) end--;
    if (end < 0) throw new ArchiveFileError(NOT_A_ZIP);

    const directorySize = tail.getUint32(end + 12, true);
    const directoryStart = tail.getUint32(end + 16, true);
    const directory = await view(file, directoryStart, directoryStart + directorySize);

    let at = 0;
    while (at + 46 <= directory.byteLength && directory.getUint32(at, true) === DIRECTORY_ENTRY) {
      const method = directory.getUint16(at + 10, true);
      const size = directory.getUint32(at + 20, true);
      const nameLength = directory.getUint16(at + 28, true);
      const trailing = directory.getUint16(at + 30, true) + directory.getUint16(at + 32, true);
      const headerStart = directory.getUint32(at + 42, true);
      const name = new TextDecoder().decode(new Uint8Array(directory.buffer, at + 46, nameLength));
      if (name !== wanted) {
        at += 46 + nameLength + trailing;
        continue;
      }

      // The local header's name and extra lengths can differ from the directory's.
      const header = await view(file, headerStart, headerStart + 30);
      if (header.getUint32(0, true) !== LOCAL_HEADER) throw new ArchiveFileError(NOT_A_ZIP);
      const start = headerStart + 30 + header.getUint16(26, true) + header.getUint16(28, true);
      const data = file.slice(start, start + size);
      if (method === 0) return await data.text();
      if (method !== 8) throw new ArchiveFileError(NOT_AN_EXPORT);
      return await new Response(data.stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
    }
  } catch (err) {
    if (err instanceof ArchiveFileError) throw err;
    // An offset past the end of the file, or bytes that do not inflate.
    throw new ArchiveFileError("That zip is damaged and could not be read.");
  }
  throw new ArchiveFileError(NOT_AN_EXPORT);
}
