/**
 * 100LS IINA 字幕打字与循环跟读插件 - 主入口
 * 支持视频内嵌悬浮面板（Overlay）与独立窗口（StandaloneWindow）双模式
 */

const { core, event, menu, standaloneWindow, overlay, mpv, file, console } = iina;

// ============ 设置读取 ============
function getSettings() {
  const defaults = {
    abPauseDuration: 1.0,
    abExtendDuration: 2.0,
    abGapThreshold: 1.0,
    abShortSubThreshold: 1.5,
  };
  function getNum(key, def) {
    try {
      const v = iina.preferences.get(key);
      if (v == null) return def;
      const n = parseFloat(v);
      return isNaN(n) ? def : n;
    } catch (e) {
      console.log("[typing-practice] 读取设置失败:", key, e);
      return def;
    }
  }
  return {
    abPauseDuration: getNum("abPauseDuration", defaults.abPauseDuration),
    abExtendDuration: getNum("abExtendDuration", defaults.abExtendDuration),
    abGapThreshold: getNum("abGapThreshold", defaults.abGapThreshold),
    abShortSubThreshold: getNum("abShortSubThreshold", defaults.abShortSubThreshold),
  };
}

const state = {
  subtitles: [],
  currentIndex: -1,
  mode: "IDLE", // IDLE, TYPING, PLAYING, PLAYING_WAITING, DONE
  source: null, // null, "external", "embedded"
  blindMode: false,
  savedSubVisibility: null,
  inputMode: "overlay", // "overlay" 内嵌视频画面 | "window" 独立窗口
  overlayReady: false,
  overlayHandlersRegistered: false,
  windowHandlersRegistered: false,
  positionTimer: null,
  embeddedWaitTimer: null,
  abLoopTimer: null,
  abStartTime: null,
  abEndTime: null,
  abPaused: false,
  abPauseAt: 0,
  abShouldPause: false,
  abPauseDurationMs: 1000,
  abThreshold: null,
  lastSubText: "",
  currentSubText: "",
  stats: { perSentence: [], embeddedErrors: 0, embeddedCorrections: 0, embeddedCount: 0 },
  sentenceStartTime: 0,
};

// ============ 盲打模式原生字幕显隐联动 ============
function syncPlayerSubVisibility() {
  try {
    const practicing = state.mode !== "IDLE" && state.mode !== "DONE";
    if (practicing && state.blindMode) {
      if (state.savedSubVisibility === null) {
        try {
          state.savedSubVisibility = mpv.getFlag("sub-visibility");
        } catch (e) {
          state.savedSubVisibility = true;
        }
      }
      mpv.set("sub-visibility", false);
    } else if (state.savedSubVisibility !== null) {
      mpv.set("sub-visibility", state.savedSubVisibility);
      state.savedSubVisibility = null;
    }
  } catch (e) {
    console.log("[typing-practice] 切换原生字幕显隐失败:", e);
  }
}

// ============ A-B 循环（字幕段循环播放，结束前暂停） ============
function startABLoop(startTime, endTime) {
  const s = getSettings();
  state.abStartTime = startTime;
  state.abEndTime = endTime;
  state.abPaused = false;
  state.abPauseAt = 0;

  const loopDuration = endTime - startTime;
  const enoughRoom = s.abPauseDuration < loopDuration - 0.3;
  state.abShouldPause = loopDuration > s.abShortSubThreshold && enoughRoom;
  state.abPauseDurationMs = s.abPauseDuration * 1000;

  state.abThreshold = state.abShouldPause
    ? Math.max(startTime + 0.3, endTime - s.abPauseDuration)
    : endTime - 0.05;

  if (state.abLoopTimer) clearInterval(state.abLoopTimer);
  state.abLoopTimer = setInterval(() => {
    try {
      const pos = core.status.position;
      const now = Date.now();

      if (state.abPaused) {
        if (now - state.abPauseAt >= state.abPauseDurationMs) {
          core.seekTo(state.abStartTime);
          core.resume();
          state.abPaused = false;
          state.abPauseAt = 0;
        }
      } else if (state.abEndTime != null && pos >= state.abThreshold) {
        if (state.abShouldPause) {
          core.pause();
          state.abPaused = true;
          state.abPauseAt = now;
        } else {
          core.seekTo(state.abStartTime);
        }
      }
    } catch (e) {
      console.log("[typing-practice] A-B 循环错误:", e);
    }
  }, 50);
}

function stopABLoop() {
  if (state.abLoopTimer) {
    clearInterval(state.abLoopTimer);
    state.abLoopTimer = null;
  }
  state.abStartTime = null;
  state.abEndTime = null;
  state.abPaused = false;
  state.abPauseAt = 0;
  state.abShouldPause = false;
  state.abPauseDurationMs = 1000;
  state.abThreshold = null;
}

function replayCurrentSentence() {
  if (state.mode !== "TYPING") return;
  if (state.abStartTime != null) {
    state.abPaused = false;
    state.abPauseAt = 0;
    core.seekTo(state.abStartTime);
    core.resume();
  } else if (state.source === "external" && state.currentIndex >= 0) {
    const sub = state.subtitles[state.currentIndex];
    if (sub && sub.startTime != null) {
      core.seekTo(sub.startTime);
      core.resume();
    }
  }
}

// ============ 字幕解析（支持 SRT / VTT / ASS / SSA） ============
function parseTime(t) {
  if (!t) return NaN;
  const s = t.trim().replace(",", ".");
  const parts = s.split(":").map(parseFloat);
  if (parts.some(isNaN)) return NaN;
  let secs = 0;
  for (const p of parts) secs = secs * 60 + p;
  return secs;
}

function cleanSubtitleText(rawLine) {
  if (!rawLine) return "";
  let s = rawLine
    .replace(/\{[^}]*\}/g, "") // ASS 样式标签 {\an8} {\pos(...)}
    .replace(/\\[Nn]/g, "\n") // 保留换行以便中英双语拆离
    .replace(/\\h/g, " ")
    .replace(/<[^>]+>/g, "") // HTML 行内标签 <i> <b> <font>
    .replace(/\[(?:music|applause|laughter|sighs?|groans?|音效|音乐|掌声)[^\]]*\]/gi, "")
    .replace(/\((?:music|applause|laughter|sighs?|groans?)[^)]*\)/gi, "")
    .replace(/[♪♫♬]+/g, "")
    .trim();
  const lines = s
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => /[a-zA-Z0-9\u4e00-\u9fff\u3040-\u30ff]/.test(l));
  if (lines.length === 0) return "";

  const enLines = [];
  const otherLines = [];
  for (const line of lines) {
    const hasCjk = /[\u4e00-\u9fff]/.test(line);
    const hasLatin = /[a-zA-Z]/.test(line);
    if (hasCjk && !hasLatin) {
      otherLines.push(line);
    } else if (hasCjk && hasLatin) {
      const cjkCount = (line.match(/[\u4e00-\u9fff]/g) || []).length;
      const latinCount = (line.match(/[a-zA-Z]/g) || []).length;
      if (cjkCount * 2 >= latinCount) otherLines.push(line);
      else enLines.push(line);
    } else {
      enLines.push(line);
    }
  }
  return (enLines.length > 0 ? enLines : otherLines).join(" ");
}

function stripBOM(s) {
  return s && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function finalizeSubtitles(items) {
  const seen = new Set();
  const deduped = [];
  for (const it of items) {
    if (isNaN(it.startTime) || isNaN(it.endTime) || it.endTime <= it.startTime) continue;
    const text = cleanSubtitleText(it.text);
    if (!text) continue;
    const key = `${it.startTime.toFixed(2)}|${it.endTime.toFixed(2)}|${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ index: 0, startTime: it.startTime, endTime: it.endTime, text });
  }
  deduped.sort((a, b) => a.startTime - b.startTime);
  deduped.forEach((item, i) => (item.index = i));
  return deduped;
}

function parseASS(normalized) {
  const lines = normalized.split("\n");
  let formatCols = null;
  const items = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^Format\s*:/i.test(line)) {
      formatCols = line
        .replace(/^Format\s*:/i, "")
        .split(",")
        .map((c) => c.trim().toLowerCase());
      continue;
    }
    if (!/^Dialogue\s*:/i.test(line)) continue;
    const payload = line.replace(/^Dialogue\s*:/i, "").trim();
    const cols = formatCols || [
      "layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text",
    ];
    const startIdx = cols.indexOf("start");
    const endIdx = cols.indexOf("end");
    const textIdx = cols.indexOf("text");
    if (startIdx === -1 || endIdx === -1 || textIdx === -1) continue;

    // ASS 的 Text 字段可以包含英文逗号，因此只切前 cols.length - 1 个逗号
    const parts = [];
    let cursor = 0;
    for (let c = 0; c < cols.length - 1; c++) {
      const comma = payload.indexOf(",", cursor);
      if (comma === -1) break;
      parts.push(payload.slice(cursor, comma));
      cursor = comma + 1;
    }
    parts.push(payload.slice(cursor));
    if (parts.length < cols.length) continue;

    const startTime = parseTime(parts[startIdx]);
    const endTime = parseTime(parts[endIdx]);
    const text = parts[textIdx];
    items.push({ startTime, endTime, text });
  }
  return finalizeSubtitles(items);
}

function parseSRTorVTT(normalized) {
  const cleanedHeader = normalized.replace(/^WEBVTT[^\n]*\n+/i, "");
  const blocks = cleanedHeader.split(/\n\s*\n/);
  const items = [];
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length < 2) continue;
    let timeIdx = -1;
    for (let i = 0; i < Math.min(3, lines.length); i++) {
      if (lines[i].indexOf("-->") !== -1) {
        timeIdx = i;
        break;
      }
    }
    if (timeIdx === -1) continue;
    const m = lines[timeIdx].match(
      /(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})/
    );
    if (!m) continue;
    const startTime = parseTime(m[1]);
    const endTime = parseTime(m[2]);
    const text = lines.slice(timeIdx + 1).join("\n");
    items.push({ startTime, endTime, text });
  }
  return finalizeSubtitles(items);
}

function parseSubtitleContent(raw, ext) {
  const text = stripBOM(raw || "");
  if (!text.trim()) return [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lowerExt = (ext || "").toLowerCase();
  if (lowerExt === ".ass" || lowerExt === ".ssa" || /\[Events\]/i.test(normalized)) {
    const assSubs = parseASS(normalized);
    if (assSubs.length > 0) return assSubs;
  }
  return parseSRTorVTT(normalized);
}

// ============ 字幕加载 ============
async function loadSubtitles() {
  state.subtitles = [];
  state.currentIndex = -1;
  state.mode = "IDLE";
  state.source = null;
  state.lastSubText = "";
  stopEmbeddedFollowMode();
  stopABLoop();
  syncPlayerSubVisibility();

  const url = core.status.url;
  if (url) {
    let videoPath = url;
    try {
      if (url.startsWith("file://")) {
        const u = new URL(url);
        videoPath = decodeURIComponent(u.pathname);
      }
    } catch (e) {
      try {
        videoPath = decodeURIComponent(url.replace(/^file:\/\//, "").replace(/^localhost?\//, "/"));
      } catch (e2) {}
    }

    for (const ext of [".srt", ".ass", ".ssa", ".vtt"]) {
      const subPath = videoPath.replace(/\.[^.]+$/, ext);
      try {
        const content = await file.read(subPath);
        if (content) {
          const subs = parseSubtitleContent(content, ext);
          if (subs.length > 0) {
            state.subtitles = subs;
            state.source = "external";
            core.osd(`已加载外挂字幕 ${subs.length} 条 (${ext})`);
            console.log(`[typing-practice] 加载外挂字幕: ${subPath} (${subs.length} 条)`);
            return;
          }
        }
      } catch (e) {
        // 同名该后缀不存在时静默继续查找下一个后缀
      }
    }
  }

  const tracks = core.subtitle.tracks;
  if (tracks && tracks.length > 0) {
    state.source = "embedded";
    core.osd("检测到内嵌字幕，实时跟随模式");
    return;
  }

  core.osd("未找到字幕，请将同名 .srt/.ass/.vtt 放到视频同目录");
}

// ============ 外挂字幕模式 ============
function findCurrentSubtitleIndex() {
  const pos = core.status.position;
  if (pos == null || state.subtitles.length === 0) return 0;
  for (let i = 0; i < state.subtitles.length; i++) {
    const s = state.subtitles[i];
    if (s.startTime <= pos && (s.endTime == null || s.endTime > pos)) {
      return i;
    }
  }
  for (let i = 0; i < state.subtitles.length; i++) {
    if (state.subtitles[i].startTime > pos) return i;
  }
  return state.subtitles.length - 1;
}

function pushCurrentSentence() {
  if (state.currentIndex < 0 || !state.subtitles[state.currentIndex]) return false;
  const sub = state.subtitles[state.currentIndex];
  return pushToInput("load-sentence", {
    index: state.currentIndex,
    text: sub.text,
    total: state.subtitles.length,
    blindMode: state.blindMode,
  });
}

function enterExternalTyping(index) {
  if (index < 0 || index >= state.subtitles.length) {
    finishPractice();
    return;
  }
  state.currentIndex = index;
  state.mode = "TYPING";
  state.sentenceStartTime = Date.now();
  state.stats.perSentence[index] = { errors: 0, corrections: 0, timeSpentMs: 0 };
  syncPlayerSubVisibility();

  const sub = state.subtitles[index];
  if (sub.startTime != null) core.seekTo(sub.startTime);
  core.resume();

  const s = getSettings();
  let loopEnd = sub.endTime;
  if (sub.startTime != null && sub.endTime != null && sub.endTime > sub.startTime) {
    if (index + 1 < state.subtitles.length) {
      const nextSub = state.subtitles[index + 1];
      const gap = nextSub.startTime - sub.endTime;
      if (gap > s.abGapThreshold) {
        loopEnd = Math.min(sub.endTime + s.abExtendDuration, nextSub.startTime - 0.3);
      }
    } else {
      loopEnd = sub.endTime + s.abExtendDuration;
    }
    startABLoop(sub.startTime, loopEnd);
  }

  pushCurrentSentence();
  core.osd(`第 ${index + 1} / ${state.subtitles.length} 句`);
}

function onExternalTypedCorrect(data) {
  const idx = state.currentIndex;
  const d = data || {};
  if (state.stats.perSentence[idx]) {
    if (d.errors != null) state.stats.perSentence[idx].errors = d.errors;
    if (d.corrections != null) state.stats.perSentence[idx].corrections = d.corrections;
    state.stats.perSentence[idx].timeSpentMs = Date.now() - state.sentenceStartTime;
  }

  stopABLoop();

  state.mode = "PLAYING";
  core.resume();
  core.osd(`第 ${idx + 1} 句完成 ✓`);

  if (state.positionTimer) clearInterval(state.positionTimer);
  state.positionTimer = setInterval(() => {
    const pos = core.status.position;
    const duration = core.status.duration;
    const nextIdx = idx + 1;

    if (nextIdx < state.subtitles.length) {
      const nextSub = state.subtitles[nextIdx];
      if (nextSub.startTime != null && pos >= nextSub.startTime - 0.1) {
        clearInterval(state.positionTimer);
        state.positionTimer = null;
        core.pause();
        enterExternalTyping(nextIdx);
      }
    } else if (duration != null && pos >= duration - 0.05) {
      clearInterval(state.positionTimer);
      state.positionTimer = null;
      finishPractice();
    }
  }, 100);
}

// ============ 内嵌字幕实时跟随模式 ============
function startEmbeddedFollowMode() {
  state.mode = "PLAYING_WAITING";
  syncPlayerSubVisibility();
  core.resume();
  core.osd("播放中，等待下一句字幕...");

  if (state.embeddedWaitTimer) clearInterval(state.embeddedWaitTimer);
  state.embeddedWaitTimer = setInterval(() => {
    try {
      const rawText = mpv.getString("sub-text");
      const cleaned = cleanSubtitleText(rawText || "");
      const pos = core.status.position;
      const duration = core.status.duration;

      if (duration != null && pos >= duration - 0.05) {
        stopEmbeddedFollowMode();
        finishPractice();
        return;
      }

      if (cleaned && cleaned !== state.lastSubText) {
        state.lastSubText = cleaned;
        stopEmbeddedFollowMode();
        enterEmbeddedTyping(cleaned);
      } else if (!cleaned && state.lastSubText) {
        state.lastSubText = "";
      }
    } catch (e) {
      console.log("[typing-practice] embedded follow error:", e);
    }
  }, 100);
}

function stopEmbeddedFollowMode() {
  if (state.embeddedWaitTimer) {
    clearInterval(state.embeddedWaitTimer);
    state.embeddedWaitTimer = null;
  }
}

function enterEmbeddedTyping(text) {
  state.mode = "TYPING";
  state.currentSubText = text;
  state.sentenceStartTime = Date.now();
  syncPlayerSubVisibility();

  let subStart = null;
  let subEnd = null;
  try {
    subStart = mpv.getNumber("sub-start");
    subEnd = mpv.getNumber("sub-end");
  } catch (e) {
    console.log("[typing-practice] 获取 sub-start/sub-end 失败:", e);
  }

  if (subStart != null && subStart >= 0) {
    core.seekTo(subStart);
  }
  core.resume();
  if (subStart != null && subEnd != null && subEnd > subStart) {
    const s = getSettings();
    startABLoop(subStart, subEnd + s.abExtendDuration);
  }

  pushToInput("load-sentence", {
    index: -1,
    text,
    total: -1,
    blindMode: state.blindMode,
  });
}

function onEmbeddedTypedCorrect(data) {
  const d = data || {};
  state.stats.embeddedErrors += d.errors || 0;
  state.stats.embeddedCorrections += d.corrections || 0;
  state.stats.embeddedCount += 1;

  stopABLoop();
  state.mode = "PLAYING_WAITING";
  core.resume();
  startEmbeddedFollowMode();
}

// ============ 双模式通信抽象 ============
function pushToInput(name, data) {
  try {
    if (state.inputMode === "overlay") {
      if (!state.overlayReady) return false;
      overlay.postMessage(name, data);
    } else {
      standaloneWindow.postMessage(name, data);
    }
    return true;
  } catch (e) {
    console.log("[typing-practice] 推送输入面板消息失败:", e);
    return false;
  }
}

function openOverlayInput() {
  try {
    state.overlayReady = false;
    ensureInputHandlers();
    overlay.loadFile("ui/overlay-input.html");
    overlay.setClickable(true);
    overlay.show();
  } catch (e) {
    console.log("[typing-practice] openOverlayInput 错误:", e);
    core.osd(`打开内嵌输入面板失败: ${e}`);
  }
}

function closeOverlayInput() {
  try {
    overlay.setClickable(false);
    overlay.hide();
    state.overlayReady = false;
  } catch (e) {
    console.log("[typing-practice] closeOverlayInput 错误:", e);
  }
}

function openInputWindow() {
  try {
    try { standaloneWindow.close(); } catch (e) {}
    ensureInputHandlers();
    standaloneWindow.loadFile("ui/input-window.html");
    standaloneWindow.setProperty({ title: "100LS 字幕打字跟读练习", resizable: true });
    standaloneWindow.open();
  } catch (e) {
    console.log("[typing-practice] openInputWindow 错误:", e);
    core.osd(`打开独立窗口失败: ${e}`);
  }
}

// ============ 模式切换 ============
function switchToWindowMode() {
  if (state.inputMode === "window") return;
  state.inputMode = "window";
  closeOverlayInput();
  openInputWindow();
  core.osd("已切换到独立窗口模式");
}

function switchToOverlayMode() {
  if (state.inputMode === "overlay") return;
  state.inputMode = "overlay";
  try { standaloneWindow.close(); } catch (e) {}
  openOverlayInput();
  core.osd("已切换到视频内嵌模式");
}

function toggleInputMode() {
  if (state.inputMode === "overlay") {
    switchToWindowMode();
  } else {
    switchToOverlayMode();
  }
}

// ============ 统一入口 ============
function startPractice() {
  if (state.source !== "embedded" && state.subtitles.length === 0) {
    core.osd("无可用字幕，请放置同名 .srt/.ass/.vtt 或启用内嵌软字幕");
    return;
  }

  try {
    if (state.inputMode === "overlay") {
      openOverlayInput();
    } else {
      openInputWindow();
    }

    if (state.source === "embedded") {
      startEmbeddedFollowMode();
      return;
    }

    const startIdx = findCurrentSubtitleIndex();
    enterExternalTyping(startIdx);
  } catch (e) {
    console.log("[typing-practice] startPractice 错误:", e);
    core.osd(`启动练习失败: ${e}`);
  }
}

function onTypedCorrect(data) {
  if (state.mode !== "TYPING") return;
  if (state.source === "embedded") {
    onEmbeddedTypedCorrect(data);
  } else {
    onExternalTypedCorrect(data);
  }
}

function finishPractice() {
  state.mode = "DONE";
  if (state.positionTimer) {
    clearInterval(state.positionTimer);
    state.positionTimer = null;
  }
  stopEmbeddedFollowMode();
  stopABLoop();
  syncPlayerSubVisibility();

  if (state.source === "embedded") {
    pushToInput("practice-finished", { accuracy: 1, total: state.stats.embeddedCount, embedded: true });
    core.osd(`练习完成！共完成 ${state.stats.embeddedCount} 句`);
  } else {
    const accuracy = computeAccuracy();
    pushToInput("practice-finished", { accuracy, total: state.subtitles.length });
    core.osd(`练习完成！正确率 ${Math.round(accuracy * 100)}%`);
  }
}

function skipSentence() {
  if (state.mode !== "TYPING" && state.mode !== "PLAYING" && state.mode !== "PLAYING_WAITING") {
    core.osd("当前不在练习中");
    return;
  }
  if (state.positionTimer) {
    clearInterval(state.positionTimer);
    state.positionTimer = null;
  }
  stopEmbeddedFollowMode();
  stopABLoop();

  if (state.source === "embedded") {
    state.mode = "PLAYING_WAITING";
    core.resume();
    core.osd("跳过本句，继续播放...");
    startEmbeddedFollowMode();
    return;
  }
  if (state.currentIndex + 1 >= state.subtitles.length) {
    finishPractice();
  } else {
    enterExternalTyping(state.currentIndex + 1);
  }
}

function resetSentence() {
  if (state.mode !== "TYPING") {
    core.osd("仅可在打字状态重置");
    return;
  }
  state.sentenceStartTime = Date.now();
  replayCurrentSentence();

  if (state.source === "embedded") {
    pushToInput("load-sentence", {
      index: -1,
      text: state.currentSubText,
      total: -1,
      blindMode: state.blindMode,
    });
    return;
  }
  if (state.currentIndex < 0) return;
  state.stats.perSentence[state.currentIndex] = { errors: 0, corrections: 0, timeSpentMs: 0 };
  pushCurrentSentence();
}

function nextSentenceManual() {
  if (state.source === "embedded") {
    core.osd("内嵌模式请用「跳过」进入下一句");
    return;
  }
  if (state.currentIndex < 0) {
    core.osd("尚未开始练习");
    return;
  }
  if (state.positionTimer) {
    clearInterval(state.positionTimer);
    state.positionTimer = null;
  }
  if (state.currentIndex + 1 >= state.subtitles.length) {
    finishPractice();
  } else {
    enterExternalTyping(state.currentIndex + 1);
  }
}

function prevSentence() {
  if (state.source === "embedded") {
    core.osd("内嵌模式不支持上一句，请拖动进度条");
    return;
  }
  if (state.currentIndex <= 0) {
    core.osd("已是第一句");
    return;
  }
  if (state.positionTimer) {
    clearInterval(state.positionTimer);
    state.positionTimer = null;
  }
  enterExternalTyping(state.currentIndex - 1);
}

function toggleBlindMode() {
  state.blindMode = !state.blindMode;
  syncPlayerSubVisibility();
  core.osd(`盲打模式: ${state.blindMode ? "开启（已自动隐藏画面字幕）" : "关闭"}`);
  if (state.mode === "TYPING") {
    if (state.source === "embedded") {
      pushToInput("load-sentence", {
        index: -1,
        text: state.currentSubText,
        total: -1,
        blindMode: state.blindMode,
      });
    } else if (state.currentIndex >= 0) {
      pushCurrentSentence();
    }
  }
}

function countComparableChars(str) {
  let count = 0;
  let prevSpace = false;
  for (const ch of str || "") {
    if (/[a-zA-Z0-9\u4e00-\u9fff\u3040-\u30ff]/.test(ch)) {
      count++;
      prevSpace = false;
    } else if (ch === " " && count > 0 && !prevSpace) {
      count++;
      prevSpace = true;
    }
  }
  if (prevSpace && count > 0) count--;
  return count;
}

function computeAccuracy() {
  let totalChars = 0;
  let totalErrors = 0;
  for (let i = 0; i < state.stats.perSentence.length; i++) {
    const s = state.stats.perSentence[i];
    const sub = state.subtitles[i];
    if (!s || !sub) continue;
    totalChars += Math.max(1, countComparableChars(sub.text));
    totalErrors += s.errors;
  }
  if (totalChars === 0) return 1;
  return Math.max(0, (totalChars - totalErrors) / totalChars);
}

function closeAllInput() {
  if (state.positionTimer) {
    clearInterval(state.positionTimer);
    state.positionTimer = null;
  }
  stopEmbeddedFollowMode();
  stopABLoop();
  state.mode = "IDLE";
  state.currentIndex = -1;
  syncPlayerSubVisibility();
  core.resume();

  if (state.inputMode === "overlay") {
    closeOverlayInput();
  } else {
    try { standaloneWindow.close(); } catch (e) {}
  }
}

// ============ 菜单注册 ============
menu.addItem(menu.item("开始打字练习", () => startPractice()));
menu.addItem(menu.item("切换输入模式（内嵌/窗口）", () => toggleInputMode()));
menu.addItem(menu.item("重听本句", () => replayCurrentSentence()));
menu.addItem(menu.item("上一句", () => prevSentence()));
menu.addItem(menu.item("下一句", () => nextSentenceManual()));
menu.addItem(menu.item("跳过本行", () => skipSentence()));
menu.addItem(menu.item("重置本行", () => resetSentence()));
menu.addItem(menu.item("切换盲打模式", () => toggleBlindMode()));

// ============ 输入面板消息处理（防重复绑定） ============
function ensureInputHandlers() {
  if (state.inputMode === "overlay" && !state.overlayHandlersRegistered) {
    overlay.onMessage("overlay-ready", () => {
      state.overlayReady = true;
      echoCurrentSentence();
    });
    overlay.onMessage("request-current", () => echoCurrentSentence());
    overlay.onMessage("action", (data) => handleInputAction(data));
    overlay.onMessage("typed-correct", (data) => onTypedCorrect(data || {}));
    state.overlayHandlersRegistered = true;
  } else if (state.inputMode === "window" && !state.windowHandlersRegistered) {
    standaloneWindow.onMessage("window-ready", () => echoCurrentSentence());
    standaloneWindow.onMessage("request-current", () => echoCurrentSentence());
    standaloneWindow.onMessage("action", (data) => handleInputAction(data));
    standaloneWindow.onMessage("typed-correct", (data) => onTypedCorrect(data || {}));
    state.windowHandlersRegistered = true;
  }
}

function echoCurrentSentence() {
  if (state.mode === "TYPING") {
    if (state.source === "embedded" && state.currentSubText) {
      pushToInput("load-sentence", {
        index: -1,
        text: state.currentSubText,
        total: -1,
        blindMode: state.blindMode,
      });
    } else if (state.currentIndex >= 0) {
      pushCurrentSentence();
    } else {
      pushToInput("load-sentence", {
        index: -1,
        text: "正在加载字幕...",
        total: -1,
        blindMode: state.blindMode,
      });
    }
  } else if (state.mode === "PLAYING_WAITING") {
    pushToInput("load-sentence", {
      index: -1,
      text: "[内嵌模式] 播放中，等待下一句字幕出现...",
      total: -1,
      blindMode: state.blindMode,
    });
  } else {
    pushToInput("load-sentence", {
      index: -1,
      text: "准备中...",
      total: -1,
      blindMode: state.blindMode,
    });
  }
}

function handleInputAction(data) {
  const d = data || {};
  if (d.type === "typed-correct") {
    onTypedCorrect(d);
  } else if (d.type === "replay") {
    replayCurrentSentence();
  } else if (d.type === "skip") {
    skipSentence();
  } else if (d.type === "reset") {
    resetSentence();
  } else if (d.type === "next") {
    nextSentenceManual();
  } else if (d.type === "prev") {
    prevSentence();
  } else if (d.type === "toggle-blind") {
    toggleBlindMode();
  } else if (d.type === "switch-to-window") {
    switchToWindowMode();
  } else if (d.type === "switch-to-overlay") {
    switchToOverlayMode();
  } else if (d.type === "window-closed") {
    closeAllInput();
  }
}

// ============ 事件监听 ============
event.on("iina.file-loaded", () => {
  loadSubtitles().then(() => {
    if (state.source === "external") {
      core.osd(`已加载外挂字幕 ${state.subtitles.length} 条，菜单点「开始打字练习」`);
    } else if (state.source === "embedded") {
      core.osd("检测到内嵌字幕，菜单点「开始打字练习」开始");
    }
  });
});

event.on("mpv.track-list-changed", () => {
  if (state.source === "external") return;
  if (state.mode === "IDLE") loadSubtitles();
});
