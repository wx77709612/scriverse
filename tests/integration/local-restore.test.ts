import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { createRuntime } from "../../src/app.js";
import { runCli } from "../../src/cli-core.js";
import { writeLocalBackup } from "../../src/local-backup.js";
import { restoreLocalBackup } from "../../src/local-restore.js";
import { seedChapter } from "../helpers.js";

describe("整库备份还原", () => {
  it("通过 CLI 将快照、正文历史、密钥和图片还原到新的数据目录", async () => {
    const root = mkdtempSync(join(tmpdir(), "scriverse-local-restore-test-"));
    const staging = join(root, "export");
    const live = join(root, "original");
    const restoredDir = join(root, "restored");
    const masterSecret = "test-local-restore-master-key-at-least-32-characters";
    const runtime = createRuntime({
      databasePath: join(live, "novel.db"), masterSecret, disableUserAuth: true, serveUi: false
    });
    try {
      mkdirSync(staging);
      const { work, chapter } = await seedChapter(runtime, "还原测试正文。");
      const character = runtime.store.createCharacter(String(work.id), { name: "测试角色" });
      const image = Buffer.from("test-restore-image");
      const sha256 = createHash("sha256").update(image).digest("hex");
      const storageKey = `${sha256.slice(0, 2)}/${sha256}.png`;
      mkdirSync(join(runtime.characterAvatarStorage.rootDirectory, sha256.slice(0, 2)), { recursive: true });
      writeFileSync(runtime.characterAvatarStorage.path(storageKey), image);
      runtime.store.setCharacterAvatar(String(character.id), {
        storageKey, sha256, mimeType: "image/png", byteLength: image.length, width: 1, height: 1
      });
      const { archivePath } = await writeLocalBackup(staging, {
        database: runtime.database, masterSecret, attachments: runtime.attachmentStorage, avatars: runtime.characterAvatarStorage
      }, new AbortController().signal);
      let stdout = "";
      const exitCode = await runCli(["restore", archivePath, "--data-dir", restoredDir], {
        cwd: root,
        stdout: { write(chunk) { stdout += chunk; } },
        fetchImpl: () => { throw new Error("还原不需要联网"); }
      });
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ dataDirectory: restoredDir, requiresNewerServer: false, filesRestored: 3 });
      expect(readFileSync(join(restoredDir, "master.key"), "utf8")).toBe(masterSecret);
      expect(readFileSync(join(restoredDir, "character-avatars", storageKey))).toEqual(image);
      expect(existsSync(join(restoredDir, "storage-manifest.json"))).toBe(true);
      const restored = new DatabaseSync(join(restoredDir, "novel.db"), { readOnly: true });
      try {
        expect(restored.prepare("SELECT content FROM chapters WHERE id = ?").get(String(chapter.id)))
          .toEqual({ content: "还原测试正文。" });
        expect(restored.prepare("SELECT COUNT(*) AS total FROM chapter_versions").get()).toEqual({ total: 1 });
        expect(restored.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        restored.close();
      }
      await expect(restoreLocalBackup(archivePath, live)).rejects.toMatchObject({ code: "BACKUP_DESTINATION_EXISTS" });
      await expect(restoreLocalBackup(archivePath, restoredDir)).rejects.toMatchObject({ code: "BACKUP_DESTINATION_EXISTS" });

      const altered = await JSZip.loadAsync(readFileSync(archivePath));
      altered.file("master.key", "x".repeat(masterSecret.length));
      const alteredPath = join(root, "altered.zip");
      const rejectedDir = join(root, "rejected");
      writeFileSync(alteredPath, await altered.generateAsync({ type: "nodebuffer" }));
      await expect(restoreLocalBackup(alteredPath, rejectedDir)).rejects.toMatchObject({ code: "BACKUP_CHECKSUM_MISMATCH" });
      expect(existsSync(rejectedDir)).toBe(false);
      expect(readdirSync(root).some((name) => name.startsWith(".scriverse-restore-"))).toBe(false);

      altered.file("../unexpected.txt", "不应写到还原目录以外的条目");
      writeFileSync(alteredPath, await altered.generateAsync({ type: "nodebuffer" }));
      await expect(restoreLocalBackup(alteredPath, rejectedDir)).rejects.toMatchObject({ code: "BACKUP_ZIP_INVALID" });
      expect(existsSync(rejectedDir)).toBe(false);
      expect(existsSync(join(root, "unexpected.txt"))).toBe(false);
    } finally {
      await runtime.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
