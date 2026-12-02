import { legacyMobileReviewPath } from "./mobile-review-route.js?v=2";

const params = new URLSearchParams(window.location.search);
window.location.replace(legacyMobileReviewPath(params, { resumeAfterLogin: true }));
