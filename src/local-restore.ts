import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { BackupRestoreError, MAX_BACKUP_DATA_BYTES, MAX_BACKUP_FILES, readBackupZip } from "./backup-zip-reader.js";
import { DATABASE_SCHEMA_VERSION } from "./database.js";
import { claimServerDataDirectory, readServerStorageManifest, STORAGE_MANIFEST_FILENAME } from "./storage-manifest.js";

const manifestName = "backup-manifest.json";
const requiredFiles = ["novel.db", "master.key"] as const;
const directories = ["attachments", "character-avatars"] as const;
const maximumManifestBytes = 10_000_000;
const assetName = /^(?:attachments|character-avatars)\/[a-f0-9]{2}\/[a-f0-9]{64}\.(?:webp|png|jpe?g|gif)$/u;
const assetDirectory = /^(?:attachments|character-avatars)(?:\/[a-f0-9]{2})?\/$/u;
const fileSchema = z.object({
  path: z.string().max(130),
  bytes: z.number().int().nonnegative().max(MAX_BACKUP_DATA_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u)
}).strict();
const manifestSchema = z.object({
  kind: z.enum(["scriverse-system-backup", "scriverse-pre-feature-data-baseline"]),
  version: z.literal(1),
  createdAt: z.iso.datetime(),
  appVersion: z.string().max(80).optional(),
  sqliteMode: z.literal("standalone-online-snapshot").optional(),
  sourceSchemaVersion: z.number().int().positive(),
  directories: z.tuple([z.literal("attachments"), z.literal("character-avatars")]),
  files: z.array(fileSchema).min(2).max(MAX_BACKUP_FILES)
}).strict();

function invalidManifest(): never {
  throw new BackupRestoreError("BACKUP_MANIFEST_INVALID", "备份清单无效，或与压缩包中的文件不一致");
}

async function ensureNewDirectory(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new BackupRestoreError("BACKUP_DESTINATION_EXISTS", "还原目录必须是一个尚未创建的路径");
}

function checkRestoredDatabase(path: string, schemaVersion: number, files: Map<string, z.infer<typeof fileSchema>>): void {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON;");
    const integrity = db.prepare("PRAGMA integrity_check(1)").get();
    if (integrity?.integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get()
      || db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete"
      || db.prepare("SELECT MAX(version) AS version FROM main.schema_migrations").get()?.version !== schemaVersion) {
      throw new Error("Invalid SQLite snapshot");
    }
    db.prepare("SELECT id FROM main.works LIMIT 1").get();
    db.prepare("SELECT id, content FROM main.chapters LIMIT 1").get();
    const assets = db.prepare(
      "SELECT 'attachments/' || storage_key AS path, stored_byte_length AS bytes, stored_sha256 AS sha256 FROM main.attachments "
      + "UNION SELECT 'character-avatars/' || storage_key, byte_length, sha256 FROM main.character_avatars "
      + "UNION SELECT 'character-avatars/' || storage_key, byte_length, sha256 FROM main.im_avatar_versions WHERE storage_key IS NOT NULL"
    );
    let referenced = 0;
    const checkedPaths = new Set<string>();
    for (const row of assets.iterate()) {
      if (typeof row.path !== "string" || !assetName.test(row.path)) invalidManifest();
      const file = files.get(row.path);
      if (!file || file.bytes !== row.bytes || file.sha256 !== row.sha256) invalidManifest();
      checkedPaths.add(row.path);
      referenced++;
      if (referenced > MAX_BACKUP_FILES) invalidManifest();
    }
    for (const name of files.keys()) {
      if (assetName.test(name) && !checkedPaths.has(name)) invalidManifest();
    }
  } catch (error) {
    if (error instanceof BackupRestoreError) throw error;
    throw new BackupRestoreError("BACKUP_DATABASE_INVALID", "还原数据库未通过完整性、外键、结构或版本检查");
  } finally {
    db.close();
  }
}

export async function restoreLocalBackup(archivePath: string, outputPath: string): Promise<{
  dataDirectory: string;
  databasePath: string;
  sourceSchemaVersion: number;
  requiresNewerServer: boolean;
  filesRestored: number;
}> {
  const dataDirectory = resolve(outputPath);
  await ensureNewDirectory(dataDirectory);
  const archive = await open(archivePath, "r");
  let stage: string | undefined;
  try {
    const zip = await readBackupZip(archive);
    const manifestEntry = zip.entries.get(manifestName);
    if (!manifestEntry || manifestEntry.directory || manifestEntry.bytes > maximumManifestBytes) invalidManifest();
    const chunks: Buffer[] = [];
    let manifestBytes = 0;
    for await (const chunk of await zip.readEntry(manifestEntry)) {
      manifestBytes += chunk.length;
      if (manifestBytes > manifestEntry.bytes) invalidManifest();
      chunks.push(chunk);
    }
    if (manifestBytes !== manifestEntry.bytes) invalidManifest();
    let manifest: z.infer<typeof manifestSchema>;
    try {
      manifest = manifestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      invalidManifest();
    }
    const files = new Map(manifest.files.map((file) => [file.path, file]));
    if (files.size !== manifest.files.length || requiredFiles.some((name) => !files.has(name))
      || manifest.files.reduce((total, file) => total + file.bytes, 0) > MAX_BACKUP_DATA_BYTES) invalidManifest();
    for (const file of manifest.files) {
      const entry = zip.entries.get(file.path);
      const allowed = file.path === "novel.db" || file.path === "master.key"
        || file.path === STORAGE_MANIFEST_FILENAME || assetName.test(file.path);
      if (!allowed || !entry || entry.directory || entry.bytes !== file.bytes) invalidManifest();
    }
    for (const [name, entry] of zip.entries) {
      if (entry.directory ? name !== "" && !assetDirectory.test(name) : name !== manifestName && !files.has(name)) invalidManifest();
    }
    if ((files.get("master.key")?.bytes ?? 0) > 8192 || (files.get(STORAGE_MANIFEST_FILENAME)?.bytes ?? 0) > 8192) {
      invalidManifest();
    }

    stage = await mkdtemp(join(dirname(dataDirectory), ".scriverse-restore-"));
    for (const directory of directories) await mkdir(join(stage, directory), { mode: 0o700 });
    for (const file of manifest.files) {
      const entry = zip.entries.get(file.path);
      if (!entry) invalidManifest();
      const target = join(stage, file.path);
      const hash = createHash("sha256");
      let bytes = 0;
      const verified = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > file.bytes) {
            callback(new BackupRestoreError("BACKUP_CHECKSUM_MISMATCH", "还原文件的实际大小与清单不一致"));
            return;
          }
          hash.update(chunk);
          callback(null, chunk);
        }
      });
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await pipeline(await zip.readEntry(entry), verified, createWriteStream(target, { flags: "wx", mode: 0o600, flush: true }));
      if (bytes !== file.bytes || hash.digest("hex") !== file.sha256) {
        throw new BackupRestoreError("BACKUP_CHECKSUM_MISMATCH", "还原文件的大小或 SHA-256 校验失败");
      }
    }
    const masterSecret = await readFile(join(stage, "master.key"), "utf8");
    if (masterSecret.trim().length < 32) invalidManifest();
    checkRestoredDatabase(join(stage, "novel.db"), manifest.sourceSchemaVersion, files);
    if (!readServerStorageManifest(stage)) claimServerDataDirectory(stage, join(stage, "novel.db"));
    await ensureNewDirectory(dataDirectory);
    await rename(stage, dataDirectory);
    stage = undefined;
    return {
      dataDirectory,
      databasePath: join(dataDirectory, "novel.db"),
      sourceSchemaVersion: manifest.sourceSchemaVersion,
      requiresNewerServer: manifest.sourceSchemaVersion > DATABASE_SCHEMA_VERSION,
      filesRestored: files.size
    };
  } finally {
    try {
      if (stage) await rm(stage, { recursive: true, force: true });
    } finally {
      await archive.close();
    }
  }
}
