import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { legacyMobileReviewPath } from "../../src/public/mobile-review-route.js";
import { parsePageRoute } from "../../src/public/page-route.js";

const publicDirectory = new URL("../../src/public/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, publicDirectory), "utf8");

describe("手机正文批注与旧入口兼容", () => {
  it("保留旧主屏幕入口，打开后跳转叙界", () => {
    const html = read("mobile-review.html");
    const manifest = JSON.parse(read("mobile-review.webmanifest")) as { start_url: string; display: string };
    expect(manifest).toMatchObject({ start_url: "/mobile-review.html", display: "standalone" });
    for (const [, asset] of html.matchAll(/(?:src|href)="\/([a-z.-]+)\?v=[^"]+"/gu)) {
      expect(asset).toBeDefined();
      expect(existsSync(fileURLToPath(new URL(asset ?? "", publicDirectory)))).toBe(true);
    }
    expect(html).toContain('src="/mobile-review.js?v=5"');
    expect(html).toContain('href="/mobile-review.webmanifest?v=1"');
    expect(html).toContain('<a href="/">打开叙界</a>');
    expect(html).not.toMatch(/<(?:form|textarea|dialog)\b/u);
    expect(read("mobile-review.js")).toContain("window.location.replace(legacyMobileReviewPath(params, { resumeAfterLogin: true }))");
    expect(read("index.html")).toContain("&feature=mobile-review-login-v3");
    expect(read("index.html")).toMatch(/styles\.css\?[^"\n]*&feature=mobile-editor-line-actions-v1/u);
    expect(read("index.html")).toMatch(/app\.js\?[^"\n]*&feature=mobile-editor-line-actions-v1/u);
  });

  it("可从阅读预览打开当前章节的正文工作台", () => {
    const html = read("index.html");
    const reader = html.match(/<header class="reader-header">[\s\S]*?<\/header>/u)?.[0];
    expect(reader).toContain('id="reader-mobile-review"');
    expect(read("app.js")).toContain('$("#reader-mobile-review").href = serializePageRoute({ view: "editor", workId: state.work.id, chapterId: target.id })');
  });

  it("手机点行号直接打开批注菜单，按选定正文版本提交", () => {
    const app = read("app.js");
    expect(app).toContain('if (event.pointerType === "touch" || isMobileViewport()) return;');
    expect(app).toContain('showLineCitationMenu(event, lineIndex, lineSelect);');
    expect(app).toContain('if (!lineButton) selectChapterLines(lineIndex, lineIndex);');
    expect(app).toContain('body: { kind, startLine: first, endLine: last, note, expectedChapterVersionNo: chapter.versionNo }');
  });

  it("旧章节链接登录后打开对应正文工作台，忽略外部跳转参数", () => {
    const target = new URLSearchParams({ work: "work_1", volume: "vol_1", chapter: "chapter&1#", returnTo: "//example.com" });
    const origin = "https://example.invalid";
    const login = new URL(legacyMobileReviewPath(target, { resumeAfterLogin: true }), origin);
    expect(login.pathname + login.hash).toBe("/#view=login");
    expect(Object.fromEntries(login.searchParams)).toEqual({ mobileReviewLogin: "1", work: "work_1", chapter: "chapter&1#" });
    const destination = new URL(legacyMobileReviewPath(login.searchParams), origin);
    expect(destination.origin).toBe(origin);
    expect(destination.pathname + destination.search).toBe("/");
    expect(parsePageRoute(destination.hash)).toMatchObject({ view: "editor", workId: "work_1", chapterId: "chapter&1#" });
    expect(read("app.js").match(/window\.location\.replace\(mobileReviewLoginDestination\)/gu)).toHaveLength(2);
  });

  it("没有章节定位信息的旧书签和主屏幕图标直接打开书架", () => {
    for (const query of ["", "work=work_1", "chapter=chapter_1", "mobileReviewLogin=1", "work=+&chapter=chapter_1"]) {
      expect(legacyMobileReviewPath(new URLSearchParams(query), { resumeAfterLogin: true })).toBe("/");
      expect(legacyMobileReviewPath(new URLSearchParams(query))).toBe("/");
    }
  });
});
