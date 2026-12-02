import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { createInflateRaw } from "node:zlib";

export const MAX_BACKUP_DATA_BYTES = 4_000_000_000;
export const MAX_BACKUP_FILES = 30_000;
export const MAX_BACKUP_ZIP_BYTES = 0xffff_ffff;

export class BackupRestoreError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "BackupRestoreError";
  }
}

type ZipEntry = {
  name: string;
  directory: boolean;
  bytes: number;
  compressedBytes: number;
  offset: number;
  method: number;
  flags: number;
  rawName: Buffer;
};

function invalidZip(): never {
  throw new BackupRestoreError("BACKUP_ZIP_INVALID", "备份包的 ZIP 结构不受支持或已经损坏");
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) invalidZip();
    offset += bytesRead;
  }
  return buffer;
}

export async function readBackupZip(file: FileHandle): Promise<{
  entries: Map<string, ZipEntry>;
  readEntry: (entry: ZipEntry) => Promise<Readable>;
}> {
  const stats = await file.stat();
  const { size } = stats;
  if (!stats.isFile() || size < 22 || size > MAX_BACKUP_ZIP_BYTES) invalidZip();
  const tailSize = Math.min(size, 65_557);
  const tail = await readAt(file, size - tailSize, tailSize);
  let footer: number;
  for (footer = tailSize - 22; footer >= 0; footer--) {
    if (tail.readUInt32LE(footer) === 0x06054b50 && footer + 22 + tail.readUInt16LE(footer + 20) === tailSize) break;
  }
  if (footer < 0 || tail.readUInt32LE(footer + 4) !== 0) invalidZip();
  const count = tail.readUInt16LE(footer + 10);
  const directoryBytes = tail.readUInt32LE(footer + 12);
  const directoryOffset = tail.readUInt32LE(footer + 16);
  if (count !== tail.readUInt16LE(footer + 8) || count >= 65_535 || directoryBytes > 20_000_000
    || directoryOffset + directoryBytes !== size - tailSize + footer) invalidZip();
  const central = await readAt(file, directoryOffset, directoryBytes);
  const entries = new Map<string, ZipEntry>();
  let cursor = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > central.length || central.readUInt32LE(cursor) !== 0x02014b50) invalidZip();
    const flags = central.readUInt16LE(cursor + 8);
    const method = central.readUInt16LE(cursor + 10);
    const compressedBytes = central.readUInt32LE(cursor + 20);
    const bytes = central.readUInt32LE(cursor + 24);
    const nameLength = central.readUInt16LE(cursor + 28);
    const next = cursor + 46 + nameLength + central.readUInt16LE(cursor + 30) + central.readUInt16LE(cursor + 32);
    const unixType = (central.readUInt32LE(cursor + 38) >>> 28) & 0xf;
    const offset = central.readUInt32LE(cursor + 42);
    if (next > central.length || central.readUInt16LE(cursor + 34) !== 0 || offset + 30 > directoryOffset
      || (flags & ~0x080e) !== 0 || (method !== 0 && method !== 8)
      || (method === 0 && compressedBytes !== bytes)) invalidZip();
    const rawName = central.subarray(cursor + 46, cursor + 46 + nameLength);
    const original = rawName.toString("latin1");
    const name = original.startsWith("./") ? original.slice(2) : original;
    const directory = original.endsWith("/");
    if (!/^[a-z0-9._/-]*$/u.test(name) || name.split("/").some((part) => part === "." || part === "..")
      || entries.has(name) || (unixType !== 0 && unixType !== (directory ? 4 : 8))
      || (directory && (bytes !== 0 || compressedBytes !== 0))) invalidZip();
    entries.set(name, { name, directory, bytes, compressedBytes, offset, method, flags, rawName });
    cursor = next;
  }
  if (cursor !== central.length) invalidZip();

  // 只接受叙界导出的单卷 ZIP，按范围读取条目，不将整个压缩包载入内存。
  return { entries, async readEntry(entry) {
    const header = await readAt(file, entry.offset, 30);
    const nameLength = header.readUInt16LE(26);
    const start = entry.offset + 30 + nameLength + header.readUInt16LE(28);
    const end = start + entry.compressedBytes;
    if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(6) !== entry.flags
      || header.readUInt16LE(8) !== entry.method || nameLength !== entry.rawName.length || end > directoryOffset
      || !(await readAt(file, entry.offset + 30, nameLength)).equals(entry.rawName)) invalidZip();
    if (entry.compressedBytes === 0) return Readable.from([]);
    const input = Readable.from((async function* () {
      for (let position = start; position < end; position += 65_536) {
        yield await readAt(file, position, Math.min(65_536, end - position));
      }
    })());
    if (entry.method === 0) return input;
    const inflate = createInflateRaw();
    input.once("error", (error) => inflate.destroy(error));
    inflate.once("close", () => input.destroy());
    return input.pipe(inflate);
  } };
}
