import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import JSZip from "jszip";
import type { AttachmentStorage } from "./attachment-storage.js";
import type { Database } from "./database.js";
import { AppError } from "./errors.js";
import { STORAGE_MANIFEST_FILENAME, type ServerStorageManifest } from "./storage-manifest.js";
import { APP_VERSION } from "./version.js";

type BackupSource = {
  database: Database;
  masterSecret: string;
  storageManifest?: ServerStorageManifest;
  attachments: AttachmentStorage;
  avatars: AttachmentStorage;
};

type BackupFile = { path: string; bytes: number; sha256: string };
type DiskAsset = { storage_key: string; bytes: number; sha256: string };
const archiveDirectories = ["attachments", "character-avatars"];

function digest(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function fileDigest(path: string, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

async function* verifiedAsset(path: string, file: BackupFile, signal: AbortSignal) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path, { signal })) {
    hash.update(chunk);
    bytes += chunk.length;
    yield chunk;
  }
  if (bytes !== file.bytes || hash.digest("hex") !== file.sha256) {
    throw new AppError(409, "BACKUP_ASSET_MISMATCH", "备份文件在读取时发生变化或已损坏");
  }
}

export async function writeLocalBackup(
  directory: string,
  source: BackupSource,
  signal: AbortSignal
): Promise<{ archivePath: string; filename: string }> {
  const createdAt = new Date().toISOString();
  const snapshotPath = join(directory, "novel.db");
  signal.throwIfAborted();
  // 从 SQLite 的一致性视图写入独立快照，备份不需要改写原数据库或截断 WAL。
  source.database.raw.prepare("VACUUM INTO ?").run(snapshotPath);
  const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
  let schemaVersion: number;
  let attachments: DiskAsset[];
  let avatars: DiskAsset[];
  try {
    const integrity = snapshot.prepare("PRAGMA integrity_check").all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok"
      || snapshot.prepare("PRAGMA foreign_key_check").get()) {
      throw new AppError(409, "BACKUP_DATABASE_INVALID", "数据库快照未通过完整性检查");
    }
    schemaVersion = Number(snapshot.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version);
    attachments = snapshot.prepare(
      "SELECT DISTINCT storage_key, stored_byte_length AS bytes, stored_sha256 AS sha256 FROM attachments"
    ).all() as DiskAsset[];
    avatars = snapshot.prepare(
      "SELECT storage_key, byte_length AS bytes, sha256 FROM character_avatars UNION "
      + "SELECT storage_key, byte_length, sha256 FROM im_avatar_versions WHERE storage_key IS NOT NULL"
    ).all() as DiskAsset[];
  } finally {
    snapshot.close();
  }

  const zip = new JSZip();
  const files: BackupFile[] = [];
  function addBuffer(path: string, buffer: Buffer): void {
    files.push({ path, bytes: buffer.length, sha256: digest(buffer) });
    zip.file(path, buffer);
  }
  for (const name of archiveDirectories) zip.folder(name);
  files.push({ path: "novel.db", bytes: (await stat(snapshotPath)).size, sha256: await fileDigest(snapshotPath, signal) });
  zip.file("novel.db", Readable.from((async function* () {
    yield* createReadStream(snapshotPath, { signal });
  })()));
  addBuffer("master.key", Buffer.from(source.masterSecret, "utf8"));
  if (source.storageManifest) {
    addBuffer(STORAGE_MANIFEST_FILENAME, Buffer.from(JSON.stringify(source.storageManifest, null, 2)));
  }

  function addAssets(rows: DiskAsset[], prefix: string, storage: AttachmentStorage): void {
    const added = new Map<string, BackupFile>();
    for (const row of rows) {
      const path = `${prefix}/${row.storage_key}`;
      const previous = added.get(path);
      if (previous) {
        if (previous.bytes !== row.bytes || previous.sha256 !== row.sha256) {
          throw new AppError(409, "BACKUP_ASSET_MISMATCH", "同一备份文件存在不一致的存储记录");
        }
        continue;
      }
      const file = { path, bytes: row.bytes, sha256: row.sha256 };
      const assetPath = storage.path(row.storage_key);
      files.push(file);
      added.set(path, file);
      zip.file(path, Readable.from(verifiedAsset(assetPath, file, signal)));
    }
  }
  addAssets(attachments, "attachments", source.attachments);
  addAssets(avatars, "character-avatars", source.avatars);
  // JSZip 的 ZIP 输出使用 32 位大小和文件数量上限。
  if (files.length > 30_000 || files.reduce((bytes, file) => bytes + file.bytes, 0) >= 4_000_000_000) {
    throw new AppError(413, "BACKUP_ARCHIVE_TOO_LARGE", "当前数据量超过单个 ZIP 备份的大小限制");
  }
  zip.file("backup-manifest.json", JSON.stringify({
    kind: "scriverse-system-backup",
    version: 1,
    createdAt,
    appVersion: APP_VERSION,
    sourceSchemaVersion: schemaVersion,
    directories: archiveDirectories,
    files
  }, null, 2));
  const archivePath = join(directory, "backup.zip");
  await pipeline(
    zip.generateNodeStream({ streamFiles: true, compression: "DEFLATE", compressionOptions: { level: 3 } }),
    createWriteStream(archivePath, { mode: 0o600, flags: "wx" }),
    { signal }
  );
  return { archivePath, filename: `scriverse-backup-${createdAt.replace(/[:.]/gu, "-")}.zip` };
}
