import { canReadPermissionModule, canWritePermissionModule } from "/work-permissions.js?v=20260818-annotation-permissions-v1";
import { normalizeChapterLineIdDraft, reconcileChapterLineIdDraft } from "/chapter-line-id-tracker.js?v=20260829-live-annotation-anchors-v1";
import { THEME_STORAGE_KEY, normalizeTheme } from "/theme.js?v=20260713-dark-mode";

const $ = (id) => document.getElementById("review-" + id);
const reading = $("reading");
const editor = $("editor");
const input = $("content");
const noteInput = $("note");
const annotationDialog = $("annotation-dialog");
const listDialog = $("annotation-list-dialog");
const pathId = encodeURIComponent;
const chapterPath = (id) => "/api/chapters/" + pathId(id);
const rangeLimit = 20;
const createModule = { note: "comments", todo: "todos" };

let session;
let directoryBusy = false;
let directoryWork;
let directoryVolumeId = "";
let work;
let chapter;
let lines = [];
let paragraphs = new Map();
let selecting = false;
let selectedRange = null;
let editBase = null;
let editLineIds = [];
let trackedEditText = "";
let editInputHint = null;
let latestChapter = null;
let saving = false;
let posting = false;
let refreshingAnnotation = false;
let annotationRequest = null;
let listRequest = 0;
let noteDrafts = { note: "", todo: "" };

function showStatus(message = "", retry = false) {
  $("status").textContent = message;
  $("retry").hidden = !retry;
}

async function request(path, method = "GET", body) {
  const headers = { Accept: "application/json" };
  if (body) {
    headers["Content-Type"] = "application/json";
    if (session?.csrfToken) headers["X-CSRF-Token"] = session.csrfToken;
  }
  let response;
  try {
    response = await fetch(path, { method, headers, cache: "no-store", body: body && JSON.stringify(body) });
  } catch {
    throw Object.assign(new Error("无法连接叙界，请检查网络后重试。"), { code: "NETWORK_UNAVAILABLE" });
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || !Object.hasOwn(result, "data")) {
    if (response.status === 401) $("login").hidden = false;
    const message = result?.error?.message ?? "叙界没有返回有效数据，请稍后重试。";
    throw Object.assign(new Error(message), { code: result?.error?.code });
  }
  return result.data;
}

function fillOptions(select, items, placeholder) {
  select.replaceChildren(new Option(placeholder, ""), ...items.map(({ id, title }) => new Option(title, id)));
  select.disabled = items.length === 0;
}

async function loadVolumes(workId) {
  const requestedWork = workId && await request("/api/works/" + pathId(workId) + "?directory=volumes");
  directoryWork = requestedWork || null;
  directoryVolumeId = "";
  fillOptions($("volume"), requestedWork?.volumes ?? [], "请选择分卷");
  fillOptions($("chapter"), [], "请选择分卷");
}

async function loadChapters(volumeId) {
  const chapters = volumeId ? await request("/api/volumes/" + pathId(volumeId) + "/chapters") : [];
  directoryVolumeId = volumeId;
  fillOptions($("chapter"), chapters, chapters.length ? "请选择章节" : "本卷暂无章节");
}

async function withDirectory(action) {
  if (directoryBusy) return;
  directoryBusy = true;
  $("work").disabled = true;
  $("volume").disabled = true;
  $("chapter").disabled = true;
  $("open").disabled = true;
  try {
    await action();
    showStatus("");
  } catch (error) {
    $("work").value = directoryWork?.id ?? "";
    $("volume").value = directoryVolumeId;
    showStatus(error.message);
  } finally {
    directoryBusy = false;
    for (const id of ["work", "volume", "chapter"]) $(id).disabled = $(id).options.length <= 1;
    $("open").disabled = !$("chapter").value;
  }
}

async function connect() {
  $("retry").hidden = true;
  $("login").hidden = true;
  showStatus("正在连接叙界…");
  try {
    session = await request("/api/auth/session");
    if (!session.authenticated) {
      $("login").hidden = false;
      showStatus("请使用你的叙界账号登录。");
      return;
    }
    const [works, health] = await Promise.all([request("/api/works"), request("/api/health")]);
    if (Number.isInteger(health.chapterAnnotationNoteMaxLength) && health.chapterAnnotationNoteMaxLength > 0) {
      noteInput.maxLength = health.chapterAnnotationNoteMaxLength;
    }
    const readable = works.filter((item) => canReadPermissionModule(item, "prose"));
    fillOptions($("work"), readable, "请选择作品");
    $("directory").hidden = readable.length === 0;
    showStatus(readable.length ? "" : "当前账号没有可阅读正文的作品。");
    if (readable.length === 1) {
      $("work").value = readable[0].id;
      await withDirectory(async () => {
        await loadVolumes(readable[0].id);
        const volumes = directoryWork.volumes;
        if (volumes.length === 1) {
          $("volume").value = volumes[0].id;
          await loadChapters(volumes[0].id);
        }
      });
    }
  } catch (error) {
    showStatus(error.message, true);
  }
}

function canAdd(kind) {
  return canWritePermissionModule(work, createModule[kind]);
}

function lineText(content) {
  return String(content ?? "").replace(/\r\n?/gu, "\n");
}

function renderSelection() {
  const toggle = $("select-lines");
  toggle.setAttribute("aria-pressed", String(selecting));
  toggle.textContent = selecting ? "退出选段" : "选段批注";
  $("selection").hidden = !selecting;
  $("selection-label").textContent = selectedRange
    ? "已选正文第 " + selectedRange.start + (selectedRange.end === selectedRange.start ? "" : "–" + selectedRange.end) + " 行"
    : "点选一段，或依次点选两端来批注多段正文。";
  for (const kind of ["note", "todo"]) {
    $("add-" + kind).hidden = !canAdd(kind);
    $("add-" + kind).disabled = !selectedRange;
  }
  for (const [line, paragraph] of paragraphs) {
    const button = paragraph.lastElementChild;
    paragraph.firstElementChild.hidden = selecting;
    button.hidden = !selecting;
    button.setAttribute("aria-pressed", String(Boolean(selectedRange && line >= selectedRange.start && line <= selectedRange.end)));
  }
}

function setChapter(data) {
  chapter = data;
  lines = lineText(data.content).split("\n");
  const content = document.createDocumentFragment();
  paragraphs = new Map();
  let afterBlank = false;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) {
      afterBlank = true;
      continue;
    }
    const paragraph = document.createElement("p");
    paragraph.className = "review-paragraph";
    paragraph.tabIndex = -1;
    paragraph.classList.toggle("review-paragraph-break", afterBlank && paragraphs.size > 0);
    afterBlank = false;
    const text = document.createElement("span");
    const button = document.createElement("button");
    text.textContent = button.textContent = line;
    button.type = "button";
    button.dataset.line = String(index + 1);
    paragraph.append(text, button);
    paragraphs.set(index + 1, paragraph);
    content.append(paragraph);
  }
  if (!paragraphs.size) {
    const empty = document.createElement("p");
    empty.textContent = "本章暂无正文。";
    content.append(empty);
  }
  reading.replaceChildren(content);
  $("title").textContent = data.title;
  $("version").textContent = "v" + data.versionNo;
  $("edit").hidden = !canWritePermissionModule(work, "prose");
  $("annotations").hidden = !canReadPermissionModule(work, "comments") && !canReadPermissionModule(work, "todos");
  $("select-lines").hidden = (!canAdd("note") && !canAdd("todo")) || !paragraphs.size;
  selecting = false;
  selectedRange = null;
  renderSelection();
}

function hasUnsavedEdit() {
  return Boolean(editBase && (input.value !== lineText(editBase.content) || (!$("edit-conflict").hidden && !latestChapter)));
}

function hasUnsavedInput() {
  return hasUnsavedEdit()
    || Boolean(noteDrafts.note.trim() || noteDrafts.todo.trim());
}

function loadEditorText(base) {
  editBase = base;
  trackedEditText = input.value = lineText(base.content);
  editLineIds = normalizeChapterLineIdDraft(trackedEditText, base.lineIds);
  editInputHint = null;
}

function trackEditorLineIds() {
  if (input.value !== trackedEditText) {
    editLineIds = reconcileChapterLineIdDraft(trackedEditText, input.value, editLineIds, editInputHint);
    trackedEditText = input.value;
  }
  editInputHint = null;
}

function startEdit() {
  loadEditorText(chapter);
  latestChapter = null;
  $("save").disabled = false;
  $("edit-conflict").hidden = true;
  $("save-status").textContent = "";
  $("directory").open = false;
  $("reading-actions").hidden = reading.hidden = $("selection").hidden = true;
  $("edit-actions").hidden = editor.hidden = false;
  input.focus();
}

function closeEdit() {
  editBase = null;
  editLineIds = [];
  trackedEditText = "";
  editInputHint = null;
  latestChapter = null;
  input.value = $("other-content").value = "";
  $("edit-actions").hidden = editor.hidden = true;
  $("reading-actions").hidden = reading.hidden = false;
  renderSelection();
  $("edit").focus();
}

async function saveChapter(event) {
  event.preventDefault();
  if (!editBase || saving) return;
  saving = true;
  $("save").disabled = $("stop-edit").disabled = $("use-latest").disabled = true;
  input.readOnly = true;
  $("save-status").textContent = "正在保存正文…";
  try {
    trackEditorLineIds();
    const body = { content: input.value, expectedVersionNo: editBase.versionNo, source: "manual" };
    if (input.value !== lineText(editBase.content) && editLineIds.length) body.lineIds = editLineIds;
    const saved = await request(chapterPath(editBase.id), "PATCH", body);
    setChapter(saved);
    closeEdit();
    showStatus("正文已保存 · v" + saved.versionNo);
  } catch (error) {
    $("save-status").textContent = "正文未保存。" + error.message;
    if (error.code === "VERSION_CONFLICT") {
      try {
        latestChapter = await request(chapterPath(editBase.id));
        $("other-label").textContent = "服务器正文 · v" + latestChapter.versionNo;
        $("other-content").value = lineText(latestChapter.content);
        $("edit-conflict").hidden = $("use-latest").hidden = false;
        $("save-status").textContent = "电脑或其他设备已保存新版。你的输入仍在，请对照服务器正文后合并。";
      } catch (readError) {
        $("save-status").textContent = "正文版本冲突，输入仍在。" + readError.message;
      }
    }
  } finally {
    saving = false;
    input.readOnly = $("stop-edit").disabled = $("use-latest").disabled = false;
    $("save").disabled = Boolean(latestChapter);
  }
}

function selectParagraph(line) {
  const anchor = selectedRange?.anchor ?? line;
  if (selectedRange && selectedRange.start === selectedRange.end && line === anchor) {
    selectedRange = null;
  } else {
    const start = Math.min(line, anchor);
    const end = Math.max(line, anchor);
    if (end - start >= rangeLimit) {
      showStatus("一次最多批注 20 行正文，请缩小选段范围。");
      return;
    }
    selectedRange = { anchor, start, end };
  }
  showStatus("");
  renderSelection();
}

function openAnnotation(kind) {
  if (!selectedRange || !canAdd(kind)) return;
  annotationRequest = {
    chapterId: chapter.id,
    kind,
    startLine: selectedRange.start,
    endLine: selectedRange.end,
    expectedChapterVersionNo: chapter.versionNo
  };
  const label = kind === "todo" ? "待办" : "评论";
  $("annotation-title").textContent = "添加" + label;
  $("note-label").textContent = label + "内容";
  $("quote").textContent = lines.slice(selectedRange.start - 1, selectedRange.end).join("\n");
  $("annotation-status").textContent = "";
  $("annotation-reselect").hidden = true;
  $("post-annotation").disabled = false;
  noteInput.value = noteDrafts[kind];
  annotationDialog.showModal();
}

async function postAnnotation(event) {
  event.preventDefault();
  if (!annotationRequest || posting) return;
  const note = noteInput.value.trim();
  if (!note) {
    $("annotation-status").textContent = "请填写内容。";
    return;
  }
  const { chapterId, ...data } = annotationRequest;
  posting = noteInput.readOnly = $("post-annotation").disabled = true;
  $("annotation-status").textContent = "正在提交…";
  try {
    await request(chapterPath(chapterId) + "/annotations", "POST", { ...data, note });
    noteDrafts[data.kind] = "";
    annotationDialog.close();
    selecting = false;
    selectedRange = null;
    renderSelection();
    showStatus(data.kind === "todo" ? "待办已添加。" : "评论已添加。");
  } catch (error) {
    $("annotation-reselect").hidden = error.code !== "VERSION_CONFLICT";
    if (error.code === "VERSION_CONFLICT") {
      $("annotation-status").textContent = "正文已更新。请在新版中重新确认引用，填写的内容会保留。";
    } else if (error.code === "NETWORK_UNAVAILABLE" || !error.code) {
      $("annotation-status").textContent = "未收到提交结果。草稿仍在，恢复连接后请先到评论与待办列表确认。";
    } else {
      $("annotation-status").textContent = error.message;
    }
  } finally {
    posting = noteInput.readOnly = false;
    $("post-annotation").disabled = !$("annotation-reselect").hidden;
  }
}

function focusAnnotation(annotation) {
  const target = paragraphs.get(annotation.startLine);
  if (!target || lines.slice(annotation.startLine - 1, annotation.endLine).join("\n") !== annotation.quote) {
    $("list-status").textContent = "这条批注的原文已变化，目前无法精确定位。";
    return;
  }
  listDialog.close();
  reading.querySelector("[data-located]")?.removeAttribute("data-located");
  target.setAttribute("data-located", "");
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "center" });
}

function renderAnnotations(annotations) {
  const host = $("annotation-list");
  const cards = annotations.map((item) => {
    const card = document.createElement("article");
    card.className = "chapter-annotation-card";
    const kind = item.kind === "todo" ? "待办" : "评论";
    const title = document.createElement("strong");
    title.textContent = item.status === "resolved" ? kind + " · 已完成" : kind;
    const note = document.createElement("p");
    note.textContent = item.note;
    const quote = document.createElement("blockquote");
    quote.textContent = item.quote;
    const actions = document.createElement("div");
    actions.className = "review-actions";
    const locate = document.createElement("button");
    locate.className = "ghost-button";
    locate.type = "button";
    locate.textContent = "定位到正文";
    locate.addEventListener("click", () => focusAnnotation(item));
    actions.append(locate);
    const canManage = canAdd("todo") && (["admin", "owner"].includes(work.accessRole) || item.createdByUserId === session.user?.user?.userId);
    if (item.kind === "todo" && item.status === "open" && canManage) {
      const resolve = document.createElement("button");
      resolve.className = "ghost-button";
      resolve.type = "button";
      resolve.textContent = "标为完成";
      resolve.addEventListener("click", async () => {
        resolve.disabled = true;
        try {
          const saved = await request("/api/chapter-annotations/" + pathId(item.id), "PATCH", {
            status: "resolved", expectedVersionNo: item.versionNo
          });
          item.status = saved.status;
          item.versionNo = saved.versionNo;
          title.textContent = kind + " · 已完成";
          locate.focus();
          resolve.remove();
          $("list-status").textContent = "待办已完成。";
        } catch (error) {
          $("list-status").textContent = error.message;
        } finally {
          resolve.disabled = false;
        }
      });
      actions.append(resolve);
    }
    card.append(title, note, quote, actions);
    return card;
  });
  host.replaceChildren(...cards);
}

async function loadAnnotations() {
  const requestId = ++listRequest;
  const current = chapter;
  $("list-status").textContent = "正在加载…";
  try {
    const latest = await request(chapterPath(current.id));
    const items = await request(chapterPath(current.id) + "/annotations");
    if (requestId !== listRequest || !listDialog.open) return;
    if (latest.versionNo !== current.versionNo) setChapter(latest);
    renderAnnotations(items);
    $("list-status").textContent = items.length ? "" : "本章暂无评论和待办。";
  } catch (error) {
    if (requestId === listRequest) $("list-status").textContent = error.message;
  }
}

$("retry").addEventListener("click", connect);
$("work").addEventListener("change", (event) => {
  const id = event.currentTarget.value;
  void withDirectory(() => loadVolumes(id));
});
$("volume").addEventListener("change", (event) => {
  const id = event.currentTarget.value;
  void withDirectory(() => loadChapters(id));
});
$("chapter").addEventListener("change", () => { $("open").disabled = !$("chapter").value; });
$("open").addEventListener("click", () => {
  if (hasUnsavedInput() && !window.confirm("离开本章会丢失未提交的内容。继续切换章节？")) return;
  const id = $("chapter").value;
  void withDirectory(async () => {
    const data = await request(chapterPath(id));
    work = directoryWork;
    noteDrafts = { note: "", todo: "" };
    setChapter(data);
    $("directory").open = false;
    $("chapter-view").hidden = false;
    $("title").focus();
  });
});
$("choose-chapter").addEventListener("click", () => {
  const directory = $("directory");
  directory.open = !directory.open;
  if (directory.open) directory.querySelector("summary").focus();
});
$("edit").addEventListener("click", startEdit);
$("stop-edit").addEventListener("click", () => {
  if (hasUnsavedEdit() && !window.confirm("退出编辑会丢失未保存的正文。继续退出？")) return;
  if (latestChapter || editBase.versionNo !== chapter.versionNo) setChapter(latestChapter ?? editBase);
  closeEdit();
});
editor.addEventListener("submit", saveChapter);
input.addEventListener("beforeinput", (event) => {
  editInputHint = { inputType: event.inputType, selectionStart: input.selectionStart, selectionEnd: input.selectionEnd };
});
input.addEventListener("input", trackEditorLineIds);
$("use-latest").addEventListener("click", () => {
  if (!latestChapter) return;
  const previous = input.value;
  loadEditorText(latestChapter);
  latestChapter = null;
  $("version").textContent = "v" + editBase.versionNo;
  $("other-label").textContent = "你刚才的输入，可对照复制";
  $("other-content").value = previous;
  $("use-latest").hidden = true;
  $("save").disabled = false;
  $("save-status").textContent = "已载入服务器正文，请合并你的修改后保存。";
  input.focus();
});
$("select-lines").addEventListener("click", () => {
  selecting = !selecting;
  selectedRange = null;
  showStatus("");
  renderSelection();
});
reading.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-line]");
  if (selecting && button) selectParagraph(Number(button.dataset.line));
});
for (const kind of ["note", "todo"]) $("add-" + kind).addEventListener("click", () => openAnnotation(kind));
noteInput.addEventListener("input", () => {
  if (annotationRequest) noteDrafts[annotationRequest.kind] = noteInput.value;
});
$("annotation-form").addEventListener("submit", postAnnotation);
$("annotation-reselect").addEventListener("click", async () => {
  const button = $("annotation-reselect");
  refreshingAnnotation = button.disabled = true;
  try {
    const latest = await request(chapterPath(annotationRequest.chapterId));
    if (!annotationDialog.open) return;
    setChapter(latest);
    annotationDialog.close();
    selecting = true;
    renderSelection();
    $("select-lines").focus();
    showStatus("已载入新版正文。重新选段后，你填写的内容会带入表单。");
  } catch (error) {
    $("annotation-status").textContent = error.message;
  } finally {
    refreshingAnnotation = button.disabled = false;
  }
});
$("annotations").addEventListener("click", () => {
  listDialog.showModal();
  $("annotation-list").replaceChildren();
  void loadAnnotations();
});
$("refresh-annotations").addEventListener("click", loadAnnotations);
listDialog.addEventListener("close", () => { listRequest += 1; });
for (const dialog of [annotationDialog, listDialog]) {
  dialog.querySelector("[data-close-dialog]").addEventListener("click", () => {
    if (dialog !== annotationDialog || (!posting && !refreshingAnnotation)) dialog.close();
  });
}
annotationDialog.addEventListener("cancel", (event) => { if (posting || refreshingAnnotation) event.preventDefault(); });
window.addEventListener("beforeunload", (event) => {
  if (hasUnsavedInput()) {
    event.preventDefault();
    event.returnValue = "";
  }
});
const viewport = window.visualViewport;
if (viewport) {
  const updateViewport = () => document.documentElement.style.setProperty("--review-viewport-height", Math.round(viewport.height) + "px");
  viewport.addEventListener("resize", updateViewport);
  updateViewport();
}
const preferDark = window.matchMedia("(prefers-color-scheme: dark)");
function syncTheme() {
  let stored;
  try { stored = localStorage.getItem(THEME_STORAGE_KEY); } catch { /* 使用系统配色 */ }
  document.documentElement.dataset.theme = normalizeTheme(stored, preferDark.matches);
}
preferDark.addEventListener("change", syncTheme);
window.addEventListener("storage", (event) => { if (event.key === THEME_STORAGE_KEY) syncTheme(); });
syncTheme();
void connect();
