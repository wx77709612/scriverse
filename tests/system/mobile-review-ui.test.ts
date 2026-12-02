import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const publicDirectory = new URL("../../src/public/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, publicDirectory), "utf8");

describe("手机正文审核入口", () => {
  it("使用独立主屏幕入口和带版本的本地资源", () => {
    const html = read("mobile-review.html");
    const manifest = JSON.parse(read("mobile-review.webmanifest")) as { start_url: string; display: string };
    expect(manifest).toMatchObject({ start_url: "/mobile-review.html", display: "standalone" });
    for (const [, asset] of html.matchAll(/(?:src|href)="\/([a-z.-]+)\?v=[^"]+"/gu)) {
      expect(asset).toBeDefined();
      expect(existsSync(fileURLToPath(new URL(asset ?? "", publicDirectory)))).toBe(true);
    }
    expect(html).toContain('src="/mobile-review.js?v=2"');
    expect(html).toContain('href="/mobile-review.css?v=1"');
    expect(html).toContain('href="/mobile-review.webmanifest?v=1"');
    expect(read("index.html")).toContain("&feature=mobile-review-login-v1");
  });

  it("让正文与批注使用各自的表单，并复用叙界登录入口", () => {
    const html = read("mobile-review.html");
    expect(html).toContain('type="submit" form="review-editor"');
    expect(html).toContain('id="review-annotation-form"');
    expect(html).toContain('aria-pressed="false" hidden>选段批注');
    expect(html).toContain('href="/?mobileReviewLogin=1#view=login"');
    expect(read("app.js")).toContain('window.location.replace("/mobile-review.html")');
    expect(html).not.toContain('id="module-nav"');
  });

  it("使用实际输入选区追踪正文行标识", () => {
    const script = read("mobile-review.js");
    expect(script).toContain('input.addEventListener("beforeinput"');
    expect(script).toContain("reconcileChapterLineIdDraft(trackedEditText, input.value, editLineIds, editInputHint)");
    expect(script).toContain("body.lineIds = editLineIds");
  });
});
