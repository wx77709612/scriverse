import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { createRuntime } from "../../src/app.js";
import { writeLocalBackup } from "../../src/local-backup.js";
import { seedChapter } from "../helpers.js";

describe("本地整库备份", () => {
  it("导出可独立打开的 SQLite、有效主密钥、角色图片和校验清单", async () => {
    const root = mkdtempSync(join(tmpdir(), "scriverse-backup-test-"));
    const secret = "test-local-backup-master-key-at-least-32-characters";
    const storageManifest = {
      kind: "scriverse-server-data",
      storageVersion: 1,
      serverId: "876a252a-f605-4b9a-b04e-0b93d5aa4a85",
      createdAt: "2026-12-01T00:00:00.000Z"
    } as const;
    const runtime = createRuntime({
      databasePath: join(root, "live.db"),
      masterSecret: secret,
      backupStorageManifest: storageManifest,
      disableUserAuth: true,
      serveUi: false
    });
    function exportBackup(name: string) {
      const directory = join(root, name);
      mkdirSync(directory);
      return writeLocalBackup(directory, {
        database: runtime.database,
        masterSecret: secret,
        storageManifest,
        attachments: runtime.attachmentStorage,
        avatars: runtime.characterAvatarStorage
      }, new AbortController().signal);
    }
    try {
      const { work, chapter } = await seedChapter(runtime, "这是只保存在隔离库中的正文。");
      const character = runtime.store.createCharacter(String(work.id), { name: "测试角色" });
      const image = Buffer.from("fake-image-data");
      const hash = createHash("sha256").update(image).digest("hex");
      const key = `${hash.slice(0, 2)}/${hash}.png`;
      const imagePath = runtime.characterAvatarStorage.path(key);
      mkdirSync(join(runtime.characterAvatarStorage.rootDirectory, hash.slice(0, 2)), { recursive: true });
      writeFileSync(imagePath, image);
      runtime.store.setCharacterAvatar(String(character.id), {
        mimeType: "image/png", byteLength: image.length, sha256: hash, storageKey: key, width: 1, height: 1
      });

      const { archivePath, filename } = await exportBackup("export");
      expect(filename).toMatch(/^scriverse-backup-.+\.zip$/u);
      const zip = await JSZip.loadAsync(readFileSync(archivePath), { checkCRC32: true });
      const manifestText = await zip.file("backup-manifest.json")!.async("string");
      const manifest = JSON.parse(manifestText) as {
        kind: string;
        version: number;
        directories: string[];
        files: Array<{ path: string; bytes: number; sha256: string }>;
      };
      expect(manifest).toMatchObject({
        kind: "scriverse-system-backup", version: 1, directories: ["attachments", "character-avatars"]
      });
      expect(manifest.files.map(({ path }) => path)).toEqual([
        "novel.db", "master.key", "storage-manifest.json", `character-avatars/${key}`
      ]);
      for (const file of manifest.files) {
        const bytes = await zip.file(file.path)!.async("nodebuffer");
        expect(bytes.length).toBe(file.bytes);
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256);
      }
      expect(await zip.file("master.key")!.async("string")).toBe(secret);
      expect(JSON.parse(await zip.file("storage-manifest.json")!.async("string"))).toEqual(storageManifest);
      expect(await zip.file(`character-avatars/${key}`)!.async("nodebuffer")).toEqual(image);
      expect(zip.file("novel.db-wal")).toBeNull();
      const restoredPath = join(root, "isolated-restore.db");
      writeFileSync(restoredPath, await zip.file("novel.db")!.async("nodebuffer"));
      const restored = new DatabaseSync(restoredPath, { readOnly: true });
      try {
        expect(restored.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(restored.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(restored.prepare("SELECT content FROM chapters WHERE id = ?").get(String(chapter.id))).toEqual({
          content: "这是只保存在隔离库中的正文。"
        });
        expect(restored.prepare("SELECT COUNT(*) AS total FROM chapter_versions").get()).toEqual({ total: 1 });
      } finally {
        restored.close();
      }

      writeFileSync(imagePath, Buffer.from("corrupt"));
      await expect(exportBackup("bad-image")).rejects.toMatchObject({ code: "BACKUP_ASSET_MISMATCH" });
      writeFileSync(imagePath, image);
      await expect(exportBackup("retry")).resolves.toHaveProperty("archivePath");
    } finally {
      await runtime.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
