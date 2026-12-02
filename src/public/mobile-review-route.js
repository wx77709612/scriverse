import { serializePageRoute } from "./page-route.js?v=20260812-reader-preview-v1&feature=global-im-return-v1&feature=page-location-v1";

export function legacyMobileReviewPath(params, { resumeAfterLogin = false } = {}) {
  const workId = params.get("work")?.trim();
  const chapterId = params.get("chapter")?.trim();
  if (!workId || !chapterId) return "/";
  if (resumeAfterLogin) {
    const query = new URLSearchParams({ mobileReviewLogin: "1", work: workId, chapter: chapterId });
    return `/?${query}#view=login`;
  }
  return "/" + serializePageRoute({ view: "editor", workId, chapterId });
}
