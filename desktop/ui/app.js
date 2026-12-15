import {
  fnv1a64Hex,
  computeStringHash,
  parseSubtitleText,
  parseEmbeddedTsvBilingual,
  buildDialogueChunks,
  tokenizeComparable,
  normalizeComparable,
  evaluateTyping,
  build100lsJson,
  buildAnkiCsv,
  buildMarkdownNotes,
} from "./engine.mjs";

// ============ 内置高频影视口语词典（离线毫秒级查词 + 支持自定义补充） ============
const MINI_DICT = {
  nothing: { p: "ˈnʌθɪŋ", d: "pron. 没有什么；无关紧要的事" },
  tell: { p: "tel", d: "v. 讲述，告诉；辨别" },
  guy: { p: "ɡaɪ", d: "n. 家伙，伙计，男人" },
  work: { p: "wɜːrk", d: "v./n. 工作，共事；运转" },
  going: { p: "ˈɡoʊɪŋ", d: "v. 去，约会 (go out with: 与…约会)" },
  gotta: { p: "ˈɡɑːtə", d: "口语缩略 (= have got to) 必定，不得不" },
  something: { p: "ˈsʌmθɪŋ", d: "pron. 某事，某种问题" },
  wrong: { p: "rɔːŋ", d: "adj. 不对劲的，有毛病的" },
  nervous: { p: "ˈnɜːrvəs", d: "adj. 紧张不安的" },
  grab: { p: "ɡræb", d: "v. 随便吃点/喝点；抓取" },
  coffee: { p: "ˈkɔːfi", d: "n. 咖啡" },
  breathe: { p: "briːð", d: "v. 呼吸，喘口气" },
  actually: { p: "ˈæktʃuəli", d: "adv. 实际上，说真的" },
  figure: { p: "ˈfɪɡjər", d: "v. 弄明白 (figure out: 想出，搞懂)" },
  reflex: { p: "ˈriːfleks", d: "n. 条件反射，本能反应" },
  shadowing: { p: "ˈʃædoʊɪŋ", d: "n. 影子跟读训练法" },
  muscle: { p: "ˈmʌsl", d: "n. 肌肉 (muscle memory: 肌肉记忆)" },
  memory: { p: "ˈmeməri", d: "n. 记忆力，回忆" },
  fluency: { p: "ˈfluːənsi", d: "n. 流利度，顺畅表达" },
  subtitle: { p: "ˈsʌbtaɪtl", d: "n. 字幕，对白台词" },
};

const DEMO_SRT = `1
00:00:00,500 --> 00:00:01,200
[Music]

2
00:00:01,500 --> 00:00:02,100
<i>Hey!</i>
嘿！

3
00:00:02,500 --> 00:00:05,300
There's nothing to tell! He's just some guy I work with!
没什么好说的！他不过是个跟我一起共事的普通家伙！

4
00:00:06,000 --> 00:00:09,600
C'mon, you're going out with the guy! There's gotta be something wrong with him!
得了吧，你都要跟他约会了！这人肯定有哪儿不对劲！

5
00:00:15,200 --> 00:00:18,400
Take a deep breath, grab some coffee, and actually listen to the rhythm.
深吸一口气，喝杯咖啡，真正去倾听语言的节奏。

6
00:00:19,100 --> 00:00:23,200
Language fluency isn't about memorizing rules; it's muscle memory and reflex!
语言的流利从来不是死记硬背语法规则，而是肌肉记忆与听觉条件反射！
`;

// ============ Tauri / macOS Native / Local Node SQLite / Browser 自动桥接层 ============
const tauriInvoke = window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke;
const isMacNative = !!window.__LS100_MAC__;
const isMacPlatform = isMacNative || /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

function showToast(message, type = "info", durationMs = 3600) {
  const box = document.getElementById("toast-container");
  if (!box) return;
  const item = document.createElement("div");
  item.className = `toast-item ${type}`;
  item.textContent = message;
  box.appendChild(item);
  setTimeout(() => {
    item.style.opacity = "0";
    item.style.transition = "opacity 0.2s";
    setTimeout(() => item.remove(), 220);
  }, durationMs);
}

async function computeVideoFileHash(file) {
  const windowBytes = 64 * 1024;
  const headBuf = new Uint8Array(await file.slice(0, Math.min(file.size, windowBytes)).arrayBuffer());
  const chunks = [headBuf];
  if (file.size > windowBytes) {
    const tailBuf = new Uint8Array(await file.slice(Math.max(0, file.size - windowBytes)).arrayBuffer());
    chunks.push(tailBuf);
  }
  return fnv1a64Hex(chunks, file.size);
}

async function apiLoadSubtitle({ fileName, subtitleRaw, extHint, fileSize, mediaHashOverride = null }) {
  if (tauriInvoke) {
    const cues = parseSubtitleText(subtitleRaw, extHint);
    const precomputedChunks = buildDialogueChunks(cues);
    const res = await tauriInvoke("load_subtitle_payload", {
      fileName,
      subtitleRaw,
      extHint,
      fileSize,
      mediaHashOverride,
      precomputedChunks,
    });
    return normalizeRustSession(res);
  }
  try {
    const r = await fetch("/api/load-subtitle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName, subtitleRaw, extHint, fileSize, mediaHash: mediaHashOverride }),
    });
    if (r.ok) return await r.json();
  } catch (_) {}

  // 纯浏览器离线回退（标记为临时会话，禁止写入数据库污染真实记录）
  const mediaHash = mediaHashOverride || computeStringHash(`${fileName}:${subtitleRaw}`);
  const cues = parseSubtitleText(subtitleRaw, extHint);
  const rawChunks = buildDialogueChunks(cues);
  return {
    sourceTag: `memory:${extHint}`,
    media: {
      mediaHash,
      fileName,
      fileSize: fileSize || subtitleRaw.length,
      durationMs: rawChunks.at(-1)?.endTimeMs || 0,
      timelineOffsetMs: 0,
      currentStage: 4,
      lastPlayedChunkId: null,
      isEphemeral: true,
    },
    chunks: rawChunks.map((c, i) => ({
      id: i + 1,
      mediaHash,
      ...c,
      playCount: 0,
      backspaceCount: 0,
      isMastered: false,
      isFlaggedHard: false,
      vocabulary: [],
    })),
  };
}

function normalizeRustSession(res) {
  return {
    sourceTag: res.source_tag,
    media: {
      mediaHash: res.media.media_hash,
      fileName: res.media.file_name,
      fileSize: res.media.file_size,
      durationMs: res.media.duration_ms,
      timelineOffsetMs: res.media.timeline_offset_ms,
      currentStage: res.media.current_stage,
      lastPlayedChunkId: res.media.last_played_chunk_id,
    },
    chunks: res.chunks.map((c) => ({
      id: c.id,
      mediaHash: c.media_hash,
      sceneIndex: c.scene_index,
      chunkIndex: c.chunk_index,
      startTimeMs: c.start_time_ms,
      endTimeMs: c.end_time_ms,
      playStartMs: c.play_start_ms,
      playEndMs: c.play_end_ms,
      enText: c.en_text,
      cnText: c.cn_text,
      isMerged: c.is_merged,
      playCount: c.play_count,
      backspaceCount: c.backspace_count,
      isMastered: c.is_mastered,
      isFlaggedHard: c.is_flagged_hard,
      vocabulary: (c.vocabulary || []).map((v) => ({
        id: v.id,
        chunkId: v.chunk_id,
        word: v.word,
        phonetic: v.phonetic,
        definition: v.definition,
      })),
    })),
  };
}

async function apiRecordPractice(params) {
  if (state.media?.isEphemeral) return;
  if (tauriInvoke) {
    return tauriInvoke("record_chunk_practice", {
      chunkId: params.chunkId,
      addPlay: params.addPlay || 0,
      backspaces: params.backspaces || 0,
      mastered: !!params.mastered,
      forceFlagHard: params.forceFlagHard ?? null,
    });
  }
  try {
    await fetch("/api/record-practice", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
  } catch (_) {}
}

async function apiSaveProgress(params) {
  if (state.media?.isEphemeral) return;
  if (tauriInvoke) {
    return tauriInvoke("save_training_progress", {
      mediaHash: params.mediaHash,
      stage: params.stage,
      lastChunkId: params.lastChunkId,
      timelineOffsetMs: params.timelineOffsetMs,
    });
  }
  try {
    await fetch("/api/save-progress", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
  } catch (_) {}
}

async function apiAddVocab(params) {
  if (state.media?.isEphemeral) return Date.now();
  if (tauriInvoke) {
    return tauriInvoke("add_vocab_note", {
      chunkId: params.chunkId,
      word: params.word,
      phonetic: params.phonetic || null,
      definition: params.definition || null,
      contextSentence: params.contextSentence || null,
    });
  }
  try {
    const r = await fetch("/api/add-vocab", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    if (r.ok) {
      const d = await r.json();
      return d.id;
    }
  } catch (_) {}
  return Date.now();
}

async function apiDeleteVocab(params) {
  if (state.media?.isEphemeral) return true;
  if (tauriInvoke) {
    try {
      await tauriInvoke("delete_vocab_note", {
        id: params.id ?? null,
        chunkId: params.chunkId ?? null,
        word: params.word ?? null,
      });
      return true;
    } catch (_) {
      return false;
    }
  }
  try {
    const r = await fetch("/api/delete-vocab", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    return r.ok;
  } catch (_) {
    return false;
  }
}

async function apiListAllVocab() {
  if (tauriInvoke) {
    try {
      return (await tauriInvoke("list_all_vocab", {})) || [];
    } catch (_) {
      return [];
    }
  }
  try {
    const r = await fetch("/api/all-vocab", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    return r.ok ? await r.json() : [];
  } catch (_) {
    return [];
  }
}

async function apiListRecentSessions() {
  if (tauriInvoke) {
    try {
      return (await tauriInvoke("list_recent_sessions", {})) || [];
    } catch (_) {
      return [];
    }
  }
  try {
    const r = await fetch("/api/recent-sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    return r.ok ? await r.json() : [];
  } catch (_) {
    return [];
  }
}

async function apiGetSession(mediaHash) {
  if (tauriInvoke) {
    return await tauriInvoke("get_session", { mediaHash });
  }
  const r = await fetch("/api/get-session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mediaHash }),
  });
  if (!r.ok) throw new Error("未找到该历史记录");
  return await r.json();
}

async function apiDeleteSession(mediaHash) {
  if (tauriInvoke) {
    try {
      const res = await tauriInvoke("delete_session", { mediaHash });
      return !!res?.ok;
    } catch (_) {
      return false;
    }
  }
  try {
    const r = await fetch("/api/delete-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mediaHash }),
    });
    return r.ok;
  } catch (_) {
    return false;
  }
}

// ============ 全局应用状态与精准区间循环状态机 ============
const state = {
  media: null,
  chunks: [],
  activeIdx: 0,
  stage: 4, // 1..5
  sidebarFilter: "all", // all | weak | vocab
  vocabScope: "local", // local | global
  globalVocab: [],
  globalVocabLoaded: false,
  vocabQuery: "",
  loopState: "IDLE", // IDLE | PLAYING | POST_ROLL | PAUSED | SEEKING
  hasVideoSource: false,
  nativeVideoActive: false,
  speed: 1.0,
  abPauseDurationMs: 1200,
  stage5ShadowPauseMs: 1500,
  stage1WeakRepeatDone: 0,
  currentBackspaces: 0,
  loopTimer: null,
  pauseTimeout: null,
  selectedWord: null,
};

const els = {
  mediaTitle: document.getElementById("media-title"),
  mediaHash: document.getElementById("media-hash"),
  sourceBadge: document.getElementById("source-badge"),
  loopStateBadge: document.getElementById("loop-state-badge"),
  stageBar: document.getElementById("stage-bar"),
  openMediaBtn: document.getElementById("open-media-btn"),
  filePicker: document.getElementById("file-picker"),
  demoBtn: document.getElementById("demo-btn"),
  historyBtn: document.getElementById("history-btn"),
  historyModal: document.getElementById("history-modal"),
  historyList: document.getElementById("history-list"),
  historyCloseBtn: document.getElementById("history-close-btn"),
  loadingOverlay: document.getElementById("loading-overlay"),
  loadingTitle: document.getElementById("loading-title"),
  loadingDesc: document.getElementById("loading-desc"),
  chunkList: document.getElementById("chunk-list"),
  countAll: document.getElementById("count-all"),
  countWeak: document.getElementById("count-weak"),
  countVocab: document.getElementById("count-vocab"),
  video: document.getElementById("video-player"),
  synthBackdrop: document.getElementById("synth-backdrop"),
  waveBars: document.getElementById("wave-bars"),
  blindCurtain: document.getElementById("blind-curtain"),
  shadowPrompt: document.getElementById("shadow-prompt"),
  dropZone: document.getElementById("drop-zone"),
  playBtn: document.getElementById("play-btn"),
  prevBtn: document.getElementById("prev-btn"),
  nextBtn: document.getElementById("next-btn"),
  replayBtn: document.getElementById("replay-btn"),
  timeReadout: document.getElementById("time-readout"),
  speedSelect: document.getElementById("speed-select"),
  offsetMinus: document.getElementById("offset-minus"),
  offsetPlus: document.getElementById("offset-plus"),
  offsetVal: document.getElementById("offset-val"),
  flagHardBtn: document.getElementById("flag-hard-btn"),
  chunkIndicator: document.getElementById("chunk-indicator"),
  metricPlays: document.getElementById("metric-plays"),
  metricBackspaces: document.getElementById("metric-backspaces"),
  metricSim: document.getElementById("metric-sim"),
  subtitleDisplay: document.getElementById("subtitle-display"),
  cnSubDisplay: document.getElementById("cn-sub-display"),
  typingZone: document.getElementById("typing-zone"),
  typingInput: document.getElementById("typing-input"),
  typingHint: document.getElementById("typing-hint"),
  vocabPopover: document.getElementById("vocab-popover"),
  popWord: document.getElementById("pop-word"),
  popPhonetic: document.getElementById("pop-phonetic"),
  popDefInput: document.getElementById("pop-def-input"),
  popSpeakBtn: document.getElementById("pop-speak-btn"),
  popTranslateBtn: document.getElementById("pop-translate-btn"),
  popDeleteBtn: document.getElementById("pop-delete-btn"),
  popSaveBtn: document.getElementById("pop-save-btn"),
  popCloseBtn: document.getElementById("pop-close-btn"),
  exportJsonBtn: document.getElementById("export-json-btn"),
  exportAnkiBtn: document.getElementById("export-anki-btn"),
  exportMdBtn: document.getElementById("export-md-btn"),
};

function setLoopState(next) {
  state.loopState = next;
  els.loopStateBadge.textContent = `STATE: ${next}`;
  els.playBtn.textContent = next === "PLAYING" || next === "POST_ROLL" ? "⏸" : "▶";
  els.waveBars.classList.toggle("playing", next === "PLAYING" || next === "POST_ROLL");
}

function playSuccessChime() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const now = ctx.currentTime;
    [523.25, 659.25, 783.99].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.06, now + idx * 0.055);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.055 + 0.18);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + idx * 0.055);
      osc.stop(now + idx * 0.055 + 0.2);
    });
  } catch (_) {}
}

function speakEnglishSentence(text, onEnd) {
  if (!("speechSynthesis" in window)) {
    setTimeout(() => onEnd && onEnd(), 1600);
    return;
  }
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = "en-US";
  utter.rate = Math.min(1.5, Math.max(0.5, state.speed));
  utter.onend = () => onEnd && onEnd();
  utter.onerror = () => onEnd && onEnd();
  window.speechSynthesis.speak(utter);
}

// ============ 加载与渲染会话 ============
function mountSession(session) {
  stopLoopTimers();
  state.media = session.media;
  state.chunks = session.chunks;
  state.stage = session.media.currentStage || 4;
  state.activeIdx = 0;
  if (session.media.lastPlayedChunkId) {
    const found = state.chunks.findIndex((c) => c.id === session.media.lastPlayedChunkId);
    if (found >= 0) state.activeIdx = found;
  }

  els.mediaTitle.textContent = state.media.fileName;
  els.mediaHash.textContent = `HASH: ${state.media.mediaHash.slice(0, 12)}`;
  els.sourceBadge.textContent = session.sourceTag.toUpperCase();
  els.offsetVal.textContent = `${Math.round(state.media.timelineOffsetMs || 0)}ms`;

  syncStageButtons();
  renderSidebar();
  activateChunk(state.activeIdx, true);
}

function syncNativeVideoViewport() {
  if (!isMacNative || !tauriInvoke) return;
  const rect = els.dropZone.getBoundingClientRect();
  const visible =
    state.nativeVideoActive &&
    state.stage !== 1 &&
    els.shadowPrompt.classList.contains("hidden") &&
    els.loadingOverlay.classList.contains("hidden");
  tauriInvoke("native_player_layout", {
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: Math.max(0, rect.height - 48),
    visible,
  }).catch(() => {});
}

if (isMacNative) {
  window.addEventListener("resize", syncNativeVideoViewport);
  new ResizeObserver(() => syncNativeVideoViewport()).observe(els.dropZone);
}

function syncStageButtons() {
  document.querySelectorAll(".stage-pill").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.stage) === state.stage);
  });
  els.blindCurtain.classList.toggle("hidden", state.stage !== 1);
  els.typingZone.classList.toggle("hidden", state.stage !== 4);
  els.vocabPopover.classList.add("hidden");
  if (state.stage !== 5) els.shadowPrompt.classList.add("hidden");
  syncNativeVideoViewport();
}

function updateCounts() {
  els.countAll.textContent = state.chunks.length;
  els.countWeak.textContent = state.chunks.filter((c) => c.isFlaggedHard).length;
  const vocabTotal = state.chunks.reduce((acc, c) => acc + (c.vocabulary?.length || 0), 0);
  els.countVocab.textContent = vocabTotal;
}

function renderSidebar() {
  updateCounts();
  els.chunkList.innerHTML = "";

  const filtered = state.chunks.filter((c) => {
    if (state.sidebarFilter === "weak") return c.isFlaggedHard;
    if (state.sidebarFilter === "vocab") return c.vocabulary && c.vocabulary.length > 0;
    return true;
  });

  if (state.sidebarFilter === "vocab") {
    const scopeBar = document.createElement("div");
    scopeBar.className = "vocab-scope-bar";
    scopeBar.innerHTML = `
      <button class="vocab-scope-btn${state.vocabScope === "local" ? " active" : ""}" data-scope="local">当前视频</button>
      <button class="vocab-scope-btn${state.vocabScope === "global" ? " active" : ""}" data-scope="global">全部视频</button>
    `;
    scopeBar.querySelectorAll(".vocab-scope-btn").forEach((b) => {
      b.onclick = async () => {
        state.vocabScope = b.dataset.scope;
        if (state.vocabScope === "global") {
          state.globalVocab = await apiListAllVocab();
          state.globalVocabLoaded = true;
        }
        renderSidebar();
      };
    });
    els.chunkList.appendChild(scopeBar);

    const toolbar = document.createElement("div");
    toolbar.className = "vocab-toolbar";
    toolbar.innerHTML = `
      <input type="text" class="vocab-search-input" id="vocab-search-input" placeholder="搜索生词 / 释义..." value="${escapeHtml(state.vocabQuery)}" />
      <button class="btn tiny" id="vocab-export-csv-btn" title="仅导出纯生词卡片 CSV">导出词卡</button>
    `;
    els.chunkList.appendChild(toolbar);

    const searchInput = toolbar.querySelector("#vocab-search-input");
    searchInput.addEventListener("input", (e) => {
      state.vocabQuery = e.target.value;
      const pos = e.target.selectionStart;
      renderSidebar();
      const nextInput = document.getElementById("vocab-search-input");
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(pos, pos);
      }
    });
    toolbar.querySelector("#vocab-export-csv-btn").onclick = () => exportPureVocabCsv();

    if (state.vocabScope === "global" && !state.globalVocabLoaded) {
      apiListAllVocab().then((list) => {
        state.globalVocab = list;
        state.globalVocabLoaded = true;
        if (state.sidebarFilter === "vocab" && state.vocabScope === "global") renderSidebar();
      });
    }

    const q = state.vocabQuery.trim().toLowerCase();
    let renderedCount = 0;

    if (state.vocabScope === "global") {
      for (const v of state.globalVocab) {
        if (
          q &&
          !v.word.toLowerCase().includes(q) &&
          !(v.definition || "").toLowerCase().includes(q) &&
          !(v.contextSentence || "").toLowerCase().includes(q) &&
          !(v.fileName || "").toLowerCase().includes(q)
        ) {
          continue;
        }
        renderedCount++;
        const card = document.createElement("div");
        card.className = "vocab-card";
        const matchedChunkIdx = state.chunks.findIndex((x) => x.id === v.chunkId);
        card.onclick = () => {
          if (matchedChunkIdx >= 0) activateChunk(matchedChunkIdx, true);
          else speakEnglishSentence(v.word);
        };
        card.innerHTML = `
          <div class="vocab-card-head">
            <div class="vocab-card-meta">
              <span class="vocab-card-word">${escapeHtml(v.word)}</span>
              <span class="vocab-card-phonetic">${v.phonetic ? `/${escapeHtml(v.phonetic)}/` : ""}</span>
            </div>
            <div class="vocab-card-actions">
              <button class="vocab-icon-btn speak" title="朗读单词">🔊</button>
              <button class="vocab-icon-btn edit" title="修改释义">✏️</button>
              <button class="vocab-icon-btn del" title="从生词本删除">🗑</button>
            </div>
          </div>
          <div class="vocab-card-def">${escapeHtml(v.definition || "未填写释义")}</div>
          ${v.contextSentence ? `<div class="vocab-card-ctx">${escapeHtml(v.contextSentence)}</div>` : ""}
          <div class="vocab-source-tag" title="${escapeHtml(v.fileName || "")}">📺 ${escapeHtml(v.fileName || "未知视频")}</div>
        `;
        card.querySelector(".vocab-icon-btn.speak").onclick = (e) => {
          e.stopPropagation();
          speakEnglishSentence(v.word);
        };
        card.querySelector(".vocab-icon-btn.edit").onclick = (e) => {
          e.stopPropagation();
          const targetChunk =
            matchedChunkIdx >= 0
              ? state.chunks[matchedChunkIdx]
              : { id: v.chunkId, enText: v.contextSentence || "", vocabulary: [v] };
          openWordPopover(v.word, targetChunk);
        };
        card.querySelector(".vocab-icon-btn.del").onclick = async (e) => {
          e.stopPropagation();
          const targetChunk =
            matchedChunkIdx >= 0
              ? state.chunks[matchedChunkIdx]
              : { id: v.chunkId, enText: v.contextSentence || "", vocabulary: [v] };
          await removeVocabEntry(targetChunk, v);
        };
        els.chunkList.appendChild(card);
      }
      if (renderedCount === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-hint";
        empty.textContent = state.globalVocab.length === 0 ? "全局生词本暂无收藏词汇。" : "没有匹配的生词记录。";
        els.chunkList.appendChild(empty);
      }
      return;
    }

    for (const chunk of filtered) {
      const realIdx = state.chunks.findIndex((x) => x.id === chunk.id);
      for (const v of chunk.vocabulary || []) {
        if (
          q &&
          !v.word.toLowerCase().includes(q) &&
          !(v.definition || "").toLowerCase().includes(q) &&
          !(chunk.enText || "").toLowerCase().includes(q)
        ) {
          continue;
        }
        renderedCount++;
        const card = document.createElement("div");
        card.className = "vocab-card";
        card.onclick = () => activateChunk(realIdx, true);
        card.innerHTML = `
          <div class="vocab-card-head">
            <div class="vocab-card-meta">
              <span class="vocab-card-word">${escapeHtml(v.word)}</span>
              <span class="vocab-card-phonetic">${v.phonetic ? `/${escapeHtml(v.phonetic)}/` : ""} · #${chunk.chunkIndex}</span>
            </div>
            <div class="vocab-card-actions">
              <button class="vocab-icon-btn speak" title="朗读单词">🔊</button>
              <button class="vocab-icon-btn edit" title="修改释义">✏️</button>
              <button class="vocab-icon-btn del" title="从生词本删除">🗑</button>
            </div>
          </div>
          <div class="vocab-card-def">${escapeHtml(v.definition || "未填写释义")}</div>
          <div class="vocab-card-ctx">${escapeHtml(chunk.enText)}</div>
        `;
        card.querySelector(".vocab-icon-btn.speak").onclick = (e) => {
          e.stopPropagation();
          speakEnglishSentence(v.word);
        };
        card.querySelector(".vocab-icon-btn.edit").onclick = (e) => {
          e.stopPropagation();
          activateChunk(realIdx, false);
          openWordPopover(v.word, chunk);
        };
        card.querySelector(".vocab-icon-btn.del").onclick = async (e) => {
          e.stopPropagation();
          await removeVocabEntry(chunk, v);
        };
        els.chunkList.appendChild(card);
      }
    }
    if (renderedCount === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-hint";
      empty.textContent = state.chunks.length === 0 ? "当前未加载视频，可点击上方「全部视频」查看跨视频生词。" : "没有匹配的生词记录。";
      els.chunkList.appendChild(empty);
    }
    return;
  }

  if (filtered.length === 0) {
    const div = document.createElement("div");
    div.className = "empty-hint";
    div.textContent =
      state.sidebarFilter === "weak"
        ? "暂无薄弱句（Stage 4 退格 ≥ 2 次或点击 🔥 标记薄弱会自动收入集训营）"
        : "尚未载入字幕数据";
    els.chunkList.appendChild(div);
    return;
  }

  let lastScene = -1;
  for (const chunk of filtered) {
    if (chunk.sceneIndex !== lastScene) {
      lastScene = chunk.sceneIndex;
      const sc = document.createElement("div");
      sc.className = "scene-divider";
      sc.textContent = `Scene ${lastScene}`;
      els.chunkList.appendChild(sc);
    }

    const realIdx = state.chunks.findIndex((x) => x.id === chunk.id);
    const card = document.createElement("div");
    card.className = `chunk-card${realIdx === state.activeIdx ? " active" : ""}`;
    card.onclick = () => activateChunk(realIdx, true);

    const tags = [];
    if (chunk.isMerged) tags.push('<span class="tag-merged">合并块</span>');
    if (chunk.isFlaggedHard) tags.push('<span class="tag-weak">🔥薄弱</span>');
    if (chunk.isMastered) tags.push('<span class="tag-mastered">✓已攻克</span>');

    card.innerHTML = `
      <div class="chunk-card-top">
        <span>#${chunk.chunkIndex} · ${formatSec(chunk.startTimeMs)}s</span>
        <span class="chunk-tags">${tags.join(" ")}</span>
      </div>
      <div class="chunk-en">${escapeHtml(chunk.enText)}</div>
      ${chunk.cnText ? `<div class="chunk-cn">${escapeHtml(chunk.cnText)}</div>` : ""}
    `;
    els.chunkList.appendChild(card);
  }
}

function formatSec(ms) {
  const s = Math.max(0, ms / 1000);
  const mins = Math.floor(s / 60);
  const secs = (s % 60).toFixed(1).padStart(4, "0");
  return `${String(mins).padStart(2, "0")}:${secs}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ============ 核心：精准区间循环状态机（兼容五阶段差异化行为） ============
function stopLoopTimers() {
  if (state.loopTimer) {
    clearInterval(state.loopTimer);
    state.loopTimer = null;
  }
  if (state.pauseTimeout) {
    clearTimeout(state.pauseTimeout);
    state.pauseTimeout = null;
  }
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  els.shadowPrompt.classList.add("hidden");
}

function currentChunk() {
  return state.chunks[state.activeIdx] || null;
}

function activateChunk(index, autoPlay = true) {
  if (!state.chunks.length) return;
  const bounded = Math.max(0, Math.min(index, state.chunks.length - 1));
  stopLoopTimers();

  state.activeIdx = bounded;
  state.currentBackspaces = 0;
  state.stage1WeakRepeatDone = 0;

  const chunk = currentChunk();
  els.typingInput.value = "";
  els.chunkIndicator.textContent = `Scene ${chunk.sceneIndex} · Chunk ${chunk.chunkIndex} / ${state.chunks.length}${chunk.isMerged ? " [智能合并对话块]" : ""}`;
  els.metricPlays.textContent = chunk.playCount;
  els.metricBackspaces.textContent = chunk.backspaceCount;
  els.metricSim.textContent = state.stage === 4 ? "0%" : "100%";
  els.flagHardBtn.classList.toggle("active", !!chunk.isFlaggedHard);

  renderStageSubtitles();
  renderSidebar();

  if (state.stage === 4) {
    setTimeout(() => els.typingInput.focus(), 20);
  }

  if (state.media) {
    state.media.lastPlayedChunkId = chunk.id;
    apiSaveProgress({
      mediaHash: state.media.mediaHash,
      stage: state.stage,
      lastChunkId: chunk.id,
      timelineOffsetMs: state.media.timelineOffsetMs || 0,
    });
  }

  if (autoPlay) {
    playActiveChunkFromStart(false);
  } else {
    setLoopState("PAUSED");
  }
}

function playActiveChunkFromStart(isManualReplay = false) {
  const chunk = currentChunk();
  if (!chunk) return;
  stopLoopTimers();

  setLoopState("SEEKING");
  // R7 语义修正：只有用户主动重听 (Tab / 重听按钮) 才累加 playCount，自动循环不污染薄弱句
  if (isManualReplay) {
    chunk.playCount += 1;
    if (chunk.playCount > 3 && !chunk.isFlaggedHard) {
      chunk.isFlaggedHard = true;
      els.flagHardBtn.classList.add("active");
      renderSidebar();
    }
    els.metricPlays.textContent = chunk.playCount;
    apiRecordPractice({ chunkId: chunk.id, addPlay: 1, backspaces: state.currentBackspaces, mastered: false });
  }

  const offset = state.media?.timelineOffsetMs || 0;
  const startMs = Math.max(0, chunk.playStartMs + offset);
  const rawEndMs = Math.max(startMs + 300, chunk.endTimeMs + offset);
  const postRollEndMs = Math.max(rawEndMs, chunk.playEndMs + offset);

  if (state.nativeVideoActive && tauriInvoke) {
    syncNativeVideoViewport();
    tauriInvoke("native_player_play_range", {
      startMs,
      speed: state.speed,
    }).catch(() => {});
    setLoopState("PLAYING");

    state.loopTimer = setInterval(async () => {
      try {
        const res = await tauriInvoke("native_player_time", {});
        const nowMs = res.currentMs ?? 0;
        els.timeReadout.textContent = `${formatSec(nowMs)} / ${formatSec(state.media?.durationMs || res.durationMs || postRollEndMs)}`;

        if (nowMs >= rawEndMs && nowMs < postRollEndMs && state.loopState === "PLAYING") {
          setLoopState("POST_ROLL");
        }
        if (nowMs >= postRollEndMs) {
          clearInterval(state.loopTimer);
          state.loopTimer = null;
          await tauriInvoke("native_player_pause", {});
          onChunkPlaybackReachedEnd();
        }
      } catch (_) {}
    }, 40);
  } else if (state.hasVideoSource) {
    els.video.playbackRate = state.speed;
    els.video.preservesPitch = true;
    els.video.webkitPreservesPitch = true;
    els.video.currentTime = startMs / 1000;
    els.video.play().catch(() => {});
    setLoopState("PLAYING");

    state.loopTimer = setInterval(() => {
      const nowMs = els.video.currentTime * 1000;
      els.timeReadout.textContent = `${formatSec(nowMs)} / ${formatSec(state.media?.durationMs || postRollEndMs)}`;

      if (nowMs >= rawEndMs && nowMs < postRollEndMs && state.loopState === "PLAYING") {
        setLoopState("POST_ROLL");
      }
      if (nowMs >= postRollEndMs) {
        clearInterval(state.loopTimer);
        state.loopTimer = null;
        els.video.pause();
        onChunkPlaybackReachedEnd();
      }
    }, 40);
  } else {
    // 无本地视频源时：驱动内置原声语音合成 + 虚拟时钟演示状态机
    setLoopState("PLAYING");
    els.timeReadout.textContent = `${formatSec(chunk.startTimeMs)} / ${formatSec(state.media?.durationMs || chunk.endTimeMs)}`;
    speakEnglishSentence(chunk.enText, () => {
      setLoopState("POST_ROLL");
      state.pauseTimeout = setTimeout(() => {
        onChunkPlaybackReachedEnd();
      }, 280);
    });
  }
}

function onChunkPlaybackReachedEnd() {
  const chunk = currentChunk();
  if (!chunk) return;
  setLoopState("PAUSED");

  if (state.stage === 4) {
    // Stage 4：播放到达句尾自动暂停，播放器静止，光标强制聚焦在输入框
    els.typingInput.focus();
    return;
  }

  if (state.stage === 1) {
    // Stage 1：遇到薄弱句自动 A-B 循环 2 次后继续下一句
    if (chunk.isFlaggedHard && state.stage1WeakRepeatDone < 1) {
      state.stage1WeakRepeatDone += 1;
      state.pauseTimeout = setTimeout(() => playActiveChunkFromStart(false), state.abPauseDurationMs);
    } else {
      state.pauseTimeout = setTimeout(() => advanceNextChunk(), 450);
    }
    return;
  }

  if (state.stage === 5) {
    // Stage 5：每个 Dialogue Chunk 播放完毕停顿 1.5s 供大声影子跟读
    els.shadowPrompt.classList.remove("hidden");
    syncNativeVideoViewport();
    state.pauseTimeout = setTimeout(() => {
      els.shadowPrompt.classList.add("hidden");
      syncNativeVideoViewport();
      advanceNextChunk();
    }, state.stage5ShadowPauseMs);
    return;
  }

  // Stage 2 & Stage 3：停顿 abPauseDuration (1.2s) 后顺滑推进或循环
  state.pauseTimeout = setTimeout(() => {
    if (state.stage === 3) {
      // 原声对照查词模式：默认单段循环方便查词精读
      playActiveChunkFromStart(false);
    } else {
      advanceNextChunk();
    }
  }, state.abPauseDurationMs);
}

function advanceNextChunk() {
  if (state.activeIdx + 1 < state.chunks.length) {
    activateChunk(state.activeIdx + 1, true);
  } else {
    setLoopState("IDLE");
  }
}

// ============ 五阶段差异化字幕渲染 ============
function renderStageSubtitles() {
  const chunk = currentChunk();
  if (!chunk) return;

  els.subtitleDisplay.innerHTML = "";
  els.cnSubDisplay.classList.add("hidden");

  if (state.stage === 1 || state.stage === 5) {
    els.subtitleDisplay.innerHTML =
      state.stage === 1
        ? '<span style="color:var(--text-dim);font-size:15px;">[Stage 1 盲听中：字幕已完全屏蔽]</span>'
        : '<span style="color:var(--text-dim);font-size:15px;">[Stage 5 脱稿验收：无字幕开口影子跟读]</span>';
    return;
  }

  if (state.stage === 2) {
    // Stage 2：仅渲染中文字幕，英文完全屏蔽
    els.subtitleDisplay.innerHTML = `<span style="font-family:var(--sans);font-size:22px;color:#f8fafc;">${escapeHtml(
      chunk.cnText || "（当前片段无对应中文译文）"
    )}</span>`;
    return;
  }

  if (state.stage === 3) {
    // Stage 3：仅渲染英文字幕，每个单词可点击即时查词与收藏
    const parts = chunk.enText.split(/(\s+)/);
    for (const part of parts) {
      if (/^\s+$/.test(part)) {
        els.subtitleDisplay.appendChild(document.createTextNode(" "));
        continue;
      }
      const cleanWord = part.replace(/^[^a-zA-Z0-9']+|[^a-zA-Z0-9']+$/g, "");
      if (!cleanWord) {
        els.subtitleDisplay.appendChild(document.createTextNode(part));
        continue;
      }
      const span = document.createElement("span");
      span.className = "word-token";
      span.textContent = part;
      span.onclick = () => openWordPopover(cleanWord, chunk);
      els.subtitleDisplay.appendChild(span);
    }
    return;
  }

  // Stage 4：逐字符实时红绿比对 + 灰色占位下划线
  renderStage4TypingDiff(els.typingInput.value);
  if (chunk.cnText) {
    els.cnSubDisplay.textContent = `语义参考：${chunk.cnText}`;
    els.cnSubDisplay.classList.remove("hidden");
  }
}

function renderStage4TypingDiff(rawTyped) {
  const chunk = currentChunk();
  if (!chunk) return;
  els.subtitleDisplay.innerHTML = "";

  const targetTokens = tokenizeComparable(chunk.enText);
  const indexMap = new Map();
  targetTokens.forEach((t, i) => indexMap.set(t.rawIndex, i));

  const typedNorm = normalizeComparable(rawTyped);

  for (let i = 0; i < chunk.enText.length; i++) {
    const ch = chunk.enText[i];
    const span = document.createElement("span");
    if (indexMap.has(i)) {
      const tokIdx = indexMap.get(i);
      const expected = targetTokens[tokIdx].char;
      let cls = "char ";
      if (tokIdx < typedNorm.length) {
        cls += typedNorm[tokIdx] === expected ? "correct" : "wrong";
      } else {
        cls += "pending";
      }
      span.className = cls;
      span.textContent = ch === " " ? "\u00A0" : ch;
    } else {
      span.className = "char skip";
      span.textContent = ch;
    }
    els.subtitleDisplay.appendChild(span);
  }

  const evalRes = evaluateTyping(chunk.enText, rawTyped);
  els.metricSim.textContent = `${Math.round(evalRes.similarity * 100)}%`;
}

// ============ Stage 3 即时查词翻译与生词本收藏 ============
const wordLookupCache = new Map();

function lookupOfflineDict(word) {
  const low = word.toLowerCase().replace(/'s$/i, "");
  const candidates = [
    low,
    low.replace(/ing$/, ""),
    low.replace(/ed$/, ""),
    low.replace(/ies$/, "y"),
    low.replace(/es$/, ""),
    low.replace(/s$/, ""),
  ];
  for (const c of candidates) {
    if (MINI_DICT[c]) return MINI_DICT[c];
  }
  return null;
}

async function apiLookupWord(word) {
  const key = word.toLowerCase();
  if (wordLookupCache.has(key)) return wordLookupCache.get(key);

  let result = { phonetic: "", definition: "" };
  const offline = lookupOfflineDict(word);
  if (offline) {
    result = { phonetic: offline.p, definition: offline.d };
  }

  if (tauriInvoke) {
    try {
      const res = await tauriInvoke("lookup_word", { word });
      if (res) {
        result.phonetic = res.phonetic || result.phonetic;
        result.definition = res.definition || result.definition;
      }
    } catch (_) {}
  } else {
    try {
      const r = await fetch("/api/lookup-word", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ word }),
      });
      if (r.ok) {
        const res = await r.json();
        result.phonetic = res.phonetic || result.phonetic;
        result.definition = res.definition || result.definition;
      }
    } catch (_) {}
  }

  if (result.definition || result.phonetic) {
    wordLookupCache.set(key, result);
  }
  return result;
}

async function removeVocabEntry(chunk, entry) {
  await apiDeleteVocab({ id: entry.id, chunkId: chunk.id, word: entry.word });
  chunk.vocabulary = (chunk.vocabulary || []).filter(
    (item) => !(item.id === entry.id || item.word.toLowerCase() === entry.word.toLowerCase())
  );
  state.globalVocab = state.globalVocab.filter(
    (item) => !(item.id === entry.id || (item.chunkId === chunk.id && item.word.toLowerCase() === entry.word.toLowerCase()))
  );
  renderSidebar();
  showToast(`已从生词本移出「${entry.word}」`, "info", 2000);
}

function exportPureVocabCsv() {
  const cell = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
  const rows = ["Word,Phonetic,Definition,Context,Source"];
  if (state.vocabScope === "global") {
    for (const v of state.globalVocab) {
      rows.push([cell(v.word), cell(v.phonetic || ""), cell(v.definition || ""), cell(v.contextSentence || ""), cell(v.fileName || "")].join(","));
    }
  } else {
    for (const c of state.chunks) {
      for (const v of c.vocabulary || []) {
        rows.push([cell(v.word), cell(v.phonetic || ""), cell(v.definition || ""), cell(c.enText), cell(formatSec(c.startTimeMs))].join(","));
      }
    }
  }
  if (rows.length === 1) {
    showToast("生词本暂无词汇可导出", "info");
    return;
  }
  const baseName = state.vocabScope === "global" ? "100LS-all" : (state.media?.fileName || "100LS").replace(/\.[^.]+$/, "");
  downloadTextFile(`${baseName}-vocab-cards.csv`, "\uFEFF" + rows.join("\n"));
  showToast(`已导出 ${rows.length - 1} 张纯生词卡 CSV`, "success");
}

async function openWordPopover(word, chunk) {
  const clean = word.trim();
  const existing = (chunk.vocabulary || []).find((v) => v.word.toLowerCase() === clean.toLowerCase());
  const offline = lookupOfflineDict(word);
  state.selectedWord = {
    word: clean,
    phonetic: existing?.phonetic || (offline ? offline.p : "查词中..."),
    chunk,
    existing,
  };
  els.popWord.textContent = clean;
  els.popPhonetic.textContent = state.selectedWord.phonetic && state.selectedWord.phonetic !== "查词中..."
    ? `/${state.selectedWord.phonetic}/`
    : "";
  els.popDefInput.value = existing?.definition || (offline ? offline.d : "");
  els.popDefInput.placeholder = existing || offline ? "中文释义（可修改）" : "正在联网翻译中...";
  els.popSaveBtn.textContent = existing ? "✓ 更新生词" : "+ 收藏到生词本";
  els.popDeleteBtn.classList.toggle("hidden", !existing);
  els.vocabPopover.classList.remove("hidden");
  els.popDefInput.focus();

  if (existing && existing.definition && existing.phonetic && existing.phonetic !== "美式原声") return;

  const looked = await apiLookupWord(clean);
  if (state.selectedWord?.word !== clean) return;
  if (looked.phonetic) {
    state.selectedWord.phonetic = looked.phonetic;
    els.popPhonetic.textContent = `/${looked.phonetic}/`;
  } else if (!offline && !existing?.phonetic) {
    state.selectedWord.phonetic = "美式原声";
    els.popPhonetic.textContent = "/美式原声/";
  }
  if (looked.definition && !els.popDefInput.value.trim()) {
    els.popDefInput.value = looked.definition;
  } else if (!looked.definition && !els.popDefInput.value.trim()) {
    els.popDefInput.placeholder = "离线未收录，可手动输入中文释义";
  }
}

els.popTranslateBtn.onclick = async () => {
  if (!state.selectedWord) return;
  const word = state.selectedWord.word;
  wordLookupCache.delete(word.toLowerCase());
  els.popDefInput.placeholder = "正在联网翻译中...";
  const looked = await apiLookupWord(word);
  if (state.selectedWord?.word !== word) return;
  if (looked.phonetic) {
    state.selectedWord.phonetic = looked.phonetic;
    els.popPhonetic.textContent = `/${looked.phonetic}/`;
  }
  if (looked.definition) {
    els.popDefInput.value = looked.definition;
    showToast(`已获取「${word}」中文释义`, "success", 2000);
  } else {
    showToast("未能联网获取释义，请检查网络或手动输入", "info");
  }
};

els.popSpeakBtn.onclick = () => {
  if (state.selectedWord) speakEnglishSentence(state.selectedWord.word);
};

els.popCloseBtn.onclick = () => {
  els.vocabPopover.classList.add("hidden");
};

els.popDeleteBtn.onclick = async () => {
  if (!state.selectedWord?.existing) return;
  await removeVocabEntry(state.selectedWord.chunk, state.selectedWord.existing);
  els.vocabPopover.classList.add("hidden");
};

els.popSaveBtn.onclick = async () => {
  if (!state.selectedWord) return;
  const { word, phonetic, chunk, existing } = state.selectedWord;
  const definition = els.popDefInput.value.trim() || "重点关注词汇";
  const id = await apiAddVocab({
    chunkId: chunk.id,
    word,
    phonetic,
    definition,
    contextSentence: chunk.enText,
  });
  chunk.vocabulary = chunk.vocabulary || [];
  if (existing) {
    existing.id = id || existing.id;
    existing.phonetic = phonetic;
    existing.definition = definition;
    showToast(`已更新「${word}」释义`, "success", 2000);
  } else {
    chunk.vocabulary.push({ id, chunkId: chunk.id, word, phonetic, definition });
    showToast(`已收藏「${word}」到生词本`, "success", 2000);
  }
  state.globalVocabLoaded = false;
  els.vocabPopover.classList.add("hidden");
  renderSidebar();
};

// ============ Stage 4 键盘听写死磕事件 ============
els.typingInput.addEventListener("input", () => {
  if (state.stage !== 4) return;
  renderStage4TypingDiff(els.typingInput.value);
});

els.typingInput.addEventListener("keydown", async (e) => {
  const chunk = currentChunk();
  if (!chunk || state.stage !== 4) return;

  if (e.key === "Backspace") {
    // R7 语义修正：仅当正在删除“错误字符或多余字符”时才计入纠错次数
    const typedNorm = normalizeComparable(els.typingInput.value);
    const targetNorm = normalizeComparable(chunk.enText);
    const deletingMistake =
      typedNorm.length > 0 &&
      (typedNorm.length > targetNorm.length ||
        typedNorm[typedNorm.length - 1] !== targetNorm[typedNorm.length - 1]);
    if (!deletingMistake) return;

    state.currentBackspaces += 1;
    chunk.backspaceCount = Math.max(chunk.backspaceCount, state.currentBackspaces);
    els.metricBackspaces.textContent = chunk.backspaceCount;

    // 规则：单句纠错 Backspace 修正次数 >= 2 次自动打上 WeakPoint 薄弱标记
    if (state.currentBackspaces >= 2 && !chunk.isFlaggedHard) {
      chunk.isFlaggedHard = true;
      els.flagHardBtn.classList.add("active");
      renderSidebar();
      apiRecordPractice({
        chunkId: chunk.id,
        addPlay: 0,
        backspaces: state.currentBackspaces,
        mastered: false,
      });
    }
  } else if (e.key === "Tab") {
    e.preventDefault();
    playActiveChunkFromStart(true);
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (e.shiftKey) {
      advanceNextChunk();
      return;
    }
    const res = evaluateTyping(chunk.enText, els.typingInput.value);
    if (!res.isExactMatch) {
      els.typingInput.classList.remove("shake");
      void els.typingInput.offsetWidth;
      els.typingInput.classList.add("shake");
      return;
    }
    chunk.isMastered = true;
    playSuccessChime();
    await apiRecordPractice({
      chunkId: chunk.id,
      addPlay: 0,
      backspaces: state.currentBackspaces,
      mastered: true,
    });
    advanceNextChunk();
  }
});

// ============ 顶部与控制栏事件绑定 ============
els.stageBar.addEventListener("click", (e) => {
  const btn = e.target.closest(".stage-pill");
  if (!btn) return;
  state.stage = Number(btn.dataset.stage);
  syncStageButtons();
  renderStageSubtitles();
  if (state.media) {
    state.media.currentStage = state.stage;
    apiSaveProgress({
      mediaHash: state.media.mediaHash,
      stage: state.stage,
      lastChunkId: currentChunk()?.id ?? null,
      timelineOffsetMs: state.media.timelineOffsetMs || 0,
    });
  }
  if (state.chunks.length) activateChunk(state.activeIdx, true);
});

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.sidebarFilter = btn.dataset.filter;
    renderSidebar();
  };
});

els.playBtn.onclick = () => {
  if (!state.chunks.length) return;
  if (state.loopState === "PLAYING" || state.loopState === "POST_ROLL") {
    stopLoopTimers();
    if (state.nativeVideoActive && tauriInvoke) {
      tauriInvoke("native_player_pause", {}).catch(() => {});
    } else if (state.hasVideoSource) {
      els.video.pause();
    }
    setLoopState("PAUSED");
  } else {
    playActiveChunkFromStart(false);
  }
};

els.replayBtn.onclick = () => playActiveChunkFromStart(true);
els.prevBtn.onclick = () => activateChunk(state.activeIdx - 1, true);
els.nextBtn.onclick = () => activateChunk(state.activeIdx + 1, true);

els.speedSelect.onchange = () => {
  state.speed = Number(els.speedSelect.value);
  if (state.nativeVideoActive && tauriInvoke) {
    tauriInvoke("native_player_set_speed", { speed: state.speed }).catch(() => {});
  } else if (state.hasVideoSource) {
    els.video.playbackRate = state.speed;
    els.video.preservesPitch = true;
  }
};

function adjustOffset(deltaMs) {
  if (!state.media) return;
  state.media.timelineOffsetMs = (state.media.timelineOffsetMs || 0) + deltaMs;
  els.offsetVal.textContent = `${Math.round(state.media.timelineOffsetMs)}ms`;
  apiSaveProgress({
    mediaHash: state.media.mediaHash,
    stage: state.stage,
    lastChunkId: currentChunk()?.id ?? null,
    timelineOffsetMs: state.media.timelineOffsetMs,
  });
}

els.offsetMinus.onclick = () => adjustOffset(-100);
els.offsetPlus.onclick = () => adjustOffset(100);

els.flagHardBtn.onclick = async () => {
  const chunk = currentChunk();
  if (!chunk) return;
  chunk.isFlaggedHard = !chunk.isFlaggedHard;
  els.flagHardBtn.classList.toggle("active", chunk.isFlaggedHard);
  renderSidebar();
  await apiRecordPractice({
    chunkId: chunk.id,
    addPlay: 0,
    backspaces: chunk.backspaceCount,
    mastered: chunk.isMastered,
    forceFlagHard: chunk.isFlaggedHard,
  });
};

// ============ 分平台快捷键初始化与提示文案 ============
function applyPlatformShortcutHints() {
  if (isMacPlatform) {
    els.prevBtn.title = "上一对话块 (⌃ Control + ←)";
    els.nextBtn.title = "下一对话块 (⌃ Control + →)";
    els.playBtn.title = "播放/暂停 (⌥ Option + Space)";
    els.flagHardBtn.title = "加入/移出薄弱句集训营 (⌃ Control + W)";
    els.openMediaBtn.title = "载入本地视频或字幕 (⌘ + O)";
    els.typingHint.innerHTML =
      'macOS 快捷键：<kbd>Tab</kbd> 重听 · <kbd>Enter</kbd> 通关 · <kbd>Shift+Enter</kbd> 跳过 · <kbd>⌃+←/→</kbd> 切句 · <kbd>⌃+W</kbd> 标记薄弱 · <kbd>⌘+1~5</kbd> 切阶段';
  } else {
    els.prevBtn.title = "上一对话块 (Ctrl + ←)";
    els.nextBtn.title = "下一对话块 (Ctrl + →)";
    els.playBtn.title = "播放/暂停 (Ctrl + Space)";
    els.flagHardBtn.title = "加入/移出薄弱句集训营 (Alt + W)";
    els.openMediaBtn.title = "载入本地视频或字幕 (Ctrl + O)";
    els.typingHint.innerHTML =
      'Windows 快捷键：<kbd>Tab</kbd> 重听 · <kbd>Enter</kbd> 通关 · <kbd>Shift+Enter</kbd> 跳过 · <kbd>Ctrl+←/→</kbd> 切句 · <kbd>Alt+W</kbd> 标记薄弱 · <kbd>Alt+1~5</kbd> 切阶段';
  }
}
applyPlatformShortcutHints();

// 全局键盘流快捷键（严格区分 macOS 与 Windows，避免 macOS 下 Cmd+←/→ 抢占光标移动或 Option+W 输出 ∑）
window.addEventListener("keydown", (e) => {
  const activeTag = document.activeElement?.tagName;
  const inInput = activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT";
  const primaryMod = isMacPlatform ? e.metaKey : e.ctrlKey;

  // 打开文件：macOS (Cmd+O) / Windows (Ctrl+O)
  if (primaryMod && !e.altKey && e.code === "KeyO") {
    e.preventDefault();
    els.openMediaBtn.click();
    return;
  }

  // 播放/暂停：macOS (Option+Space) / Windows (Ctrl+Space)，非输入焦点时直接 Space
  if ((isMacPlatform ? e.altKey && e.code === "Space" : e.ctrlKey && e.code === "Space") || (!inInput && e.code === "Space")) {
    e.preventDefault();
    els.playBtn.click();
    return;
  }

  // 上/下一对话块：macOS (Control + ←/→ 或 Cmd + [/]) | Windows (Ctrl + ←/→)
  const isPrev = isMacPlatform
    ? (e.ctrlKey && !e.metaKey && e.key === "ArrowLeft") || (e.metaKey && e.code === "BracketLeft")
    : (e.ctrlKey && !e.metaKey && e.key === "ArrowLeft");
  const isNext = isMacPlatform
    ? (e.ctrlKey && !e.metaKey && e.key === "ArrowRight") || (e.metaKey && e.code === "BracketRight")
    : (e.ctrlKey && !e.metaKey && e.key === "ArrowRight");

  if (isPrev) {
    e.preventDefault();
    activateChunk(state.activeIdx - 1, true);
    return;
  }
  if (isNext) {
    e.preventDefault();
    activateChunk(state.activeIdx + 1, true);
    return;
  }

  // 标记薄弱句：macOS (Control + W) | Windows (Alt + W)
  const isFlagWeak = isMacPlatform
    ? (e.ctrlKey && !e.metaKey && !e.altKey && e.code === "KeyW")
    : (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyW");
  if (isFlagWeak) {
    e.preventDefault();
    els.flagHardBtn.click();
    return;
  }

  // 切换五阶段：macOS (Cmd+1~5) / Windows (Alt+1~5) / 非输入焦点时直接 1~5
  const stageMod = isMacPlatform ? (e.metaKey && !e.ctrlKey) : (e.altKey && !e.ctrlKey);
  if ((stageMod || !inInput) && /^[1-5]$/.test(e.key)) {
    e.preventDefault();
    const btn = document.querySelector(`.stage-pill[data-stage="${e.key}"]`);
    if (btn) btn.click();
    return;
  }

  if (!inInput && e.key === "Tab") {
    e.preventDefault();
    playActiveChunkFromStart(true);
  }
});

// ============ 文件拖入与原生选择器（支持单视频自动抽字幕 / 视频+字幕 / .100ls.json） ============
async function import100lsPackageToNative(rawJson) {
  const pkg = JSON.parse(rawJson);
  if (!pkg?.meta?.media_hash || !Array.isArray(pkg.scenes)) {
    throw new Error("无效的 .100ls.json 同步包格式");
  }
  const flat = [];
  for (const sc of pkg.scenes || []) {
    for (const ch of sc.chunks || []) {
      flat.push({
        sceneIndex: sc.scene_index,
        chunkIndex: ch.chunk_index,
        startTimeMs: ch.start_ms,
        endTimeMs: ch.end_ms,
        enText: ch.en,
        cnText: ch.cn || null,
        isMerged: false,
        isFlaggedHard: !!ch.is_flagged_hard,
        vocabulary: ch.vocabulary || [],
      });
    }
  }
  const saved = await tauriInvoke("commit_native_chunks", {
    mediaHash: pkg.meta.media_hash,
    fileName: pkg.meta.file_name,
    fileSize: rawJson.length,
    durationMs: flat.at(-1)?.endTimeMs || 0,
    sourceTag: "import:100ls.json",
    stage: pkg.training_state?.current_stage || 4,
    timelineOffsetMs: pkg.meta.timeline_offset_ms || 0,
    chunks: flat,
  });
  await mountNativeSession(saved, null);
  showToast(`已导入同步包 ${pkg.meta.file_name} (${flat.length} 个对话块)`, "success");
}

async function importNativePaths(paths) {
  if (!paths || !paths.length || !tauriInvoke) return;
  els.loadingOverlay.classList.remove("hidden");
  els.loadingTitle.textContent = "正在解析视频、音频与内嵌双语字幕...";
  els.loadingDesc.textContent = "MKV 首次导入将进行无损快速封装并抽取出全部对话块";
  syncNativeVideoViewport();

  try {
    const res = await tauriInvoke("import_native_media", { paths });
    if (res.needsPackageImport && res.packageJson) {
      await import100lsPackageToNative(res.packageJson);
    } else if (res.needsSubtitleOnly && (res.embeddedTsv || res.externalSubRaw)) {
      const cues = res.embeddedTsv
        ? parseEmbeddedTsvBilingual(res.embeddedTsv)
        : parseSubtitleText(res.externalSubRaw, res.externalExt || "srt");
      const chunks = buildDialogueChunks(cues);
      if (chunks.length === 0) {
        throw new Error("未能在视频内嵌轨或外挂字幕找到可用文本对白，请检查字幕格式");
      }
      const saved = await tauriInvoke("commit_native_chunks", {
        mediaHash: res.mediaHash,
        fileName: res.fileName,
        fileSize: res.fileSize,
        durationMs: res.durationMs || chunks.at(-1)?.endTimeMs || 0,
        sourceTag: res.sourceTag || "embedded:avhelper",
        localPath: res.localPath || null,
        chunks,
      });
      await mountNativeSession(saved, res.playablePath);
      showToast(`已成功载入 ${res.fileName || "媒体文件"} (${chunks.length} 个对话块)`, "success");
    } else if (res.session) {
      await mountNativeSession(res.session, res.playablePath);
      showToast(`已成功载入 ${res.fileName || "媒体文件"}`, "success");
    } else {
      throw new Error("未能识别媒体或字幕内容");
    }
  } catch (err) {
    showToast(`导入失败：${err.message || err}`, "error", 5500);
  } finally {
    els.loadingOverlay.classList.add("hidden");
    syncNativeVideoViewport();
  }
}

async function mountNativeSession(rustSession, playablePath) {
  const session = normalizeRustSession(rustSession);
  if (playablePath && tauriInvoke) {
    await tauriInvoke("native_player_load", { path: playablePath });
    state.nativeVideoActive = true;
    state.hasVideoSource = true;
    els.synthBackdrop.classList.add("hidden");
  } else {
    state.nativeVideoActive = false;
    state.hasVideoSource = false;
    els.synthBackdrop.classList.remove("hidden");
  }
  mountSession(session);
  syncNativeVideoViewport();
}

async function handleFilesSelected(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  let videoFile = null;
  let subFile = null;
  let pkgFile = null;

  for (const f of files) {
    const lower = f.name.toLowerCase();
    if (lower.endsWith(".100ls.json") || lower.endsWith(".json")) pkgFile = f;
    else if (/\.(srt|ass|ssa|vtt)$/.test(lower)) subFile = f;
    else if (/\.(mp4|mkv|webm|mov|mp3|wav|m4a)$/.test(lower)) videoFile = f;
  }

  let videoHash = null;
  if (videoFile) {
    try {
      videoHash = await computeVideoFileHash(videoFile);
    } catch (_) {}
    const isMkv = /\.mkv$/i.test(videoFile.name);
    if (!isMacNative || !isMkv) {
      if (isMacNative && tauriInvoke) {
        tauriInvoke("native_player_unload", {}).catch(() => {});
      }
      els.video.src = URL.createObjectURL(videoFile);
      state.hasVideoSource = true;
      state.nativeVideoActive = false;
      els.synthBackdrop.classList.add("hidden");
    }
  }

  if (pkgFile) {
    try {
      const rawJson = await pkgFile.text();
      if (isMacNative && tauriInvoke) {
        await import100lsPackageToNative(rawJson);
        return;
      }
      const pkg = JSON.parse(rawJson);
      if (!pkg?.meta?.media_hash || !Array.isArray(pkg.scenes)) {
        throw new Error("无效的 .100ls.json 同步包格式");
      }
      try {
        const r = await fetch("/api/import-100ls", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ packageJson: rawJson }),
        });
        if (r.ok) {
          mountSession(await r.json());
          showToast(`已导入同步包 ${pkg.meta.file_name}`, "success");
          return;
        }
      } catch (_) {}
      const flat = [];
      let idCounter = 1;
      for (const sc of pkg.scenes || []) {
        for (const ch of sc.chunks || []) {
          flat.push({
            id: idCounter++,
            mediaHash: pkg.meta.media_hash,
            sceneIndex: sc.scene_index,
            chunkIndex: ch.chunk_index,
            startTimeMs: ch.start_ms,
            endTimeMs: ch.end_ms,
            playStartMs: Math.max(0, ch.start_ms - 400),
            playEndMs: ch.end_ms + 600,
            enText: ch.en,
            cnText: ch.cn,
            isMerged: false,
            playCount: 0,
            backspaceCount: ch.backspace_count || 0,
            isMastered: false,
            isFlaggedHard: !!ch.is_flagged_hard,
            vocabulary: ch.vocabulary || [],
          });
        }
      }
      mountSession({
        sourceTag: "import:100ls.json",
        media: {
          mediaHash: pkg.meta.media_hash,
          fileName: pkg.meta.file_name,
          fileSize: rawJson.length,
          durationMs: flat.at(-1)?.endTimeMs || 0,
          timelineOffsetMs: pkg.meta.timeline_offset_ms || 0,
          currentStage: pkg.training_state?.current_stage || 4,
          lastPlayedChunkId: null,
          isEphemeral: isMacNative,
        },
        chunks: flat,
      });
      showToast(`已导入同步包 ${pkg.meta.file_name} (${flat.length} 个对话块)`, "success");
    } catch (err) {
      showToast(`导入 .100ls.json 失败：${err.message || err}`, "error", 5000);
    }
    return;
  }

  if (subFile) {
    try {
      const rawSub = await subFile.text();
      const ext = subFile.name.split(".").pop() || "srt";
      const session = await apiLoadSubtitle({
        fileName: videoFile ? videoFile.name : subFile.name,
        subtitleRaw: rawSub,
        extHint: ext,
        fileSize: videoFile ? videoFile.size : subFile.size,
        mediaHashOverride: videoHash,
      });
      if (!session.chunks || session.chunks.length === 0) {
        showToast("字幕文件中未解析出有效对白，请检查格式", "error", 4500);
        return;
      }
      mountSession(session);
      showToast(`已载入 ${session.chunks.length} 个对话块`, "success");
    } catch (err) {
      showToast(`加载字幕失败：${err.message || err}`, "error", 4500);
    }
    return;
  }

  if (videoFile) {
    const tip = isMacNative
      ? "macOS 拖拽 MKV/单视频无法自动抽取内嵌字幕，请点击右上角「载入视频/字幕」按钮选择视频，或将 .srt/.ass 与 .mp4 一起拖入"
      : "网页模式无法直接抽取 MKV/MP4 内嵌字幕，请将同名 .srt/.ass 与视频一起拖入";
    showToast(tip, "info", 6000);
  }
}

// ============ 最近学习记录（历史会话一键恢复） ============
function formatRelativeTime(tsSec) {
  if (!tsSec) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - tsSec);
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

async function openHistoryModal() {
  els.historyModal.classList.remove("hidden");
  els.historyList.innerHTML = '<div class="empty-hint">正在加载学习记录...</div>';
  const sessions = await apiListRecentSessions();
  els.historyList.innerHTML = "";
  if (!sessions.length) {
    els.historyList.innerHTML = '<div class="empty-hint">暂无持久化学习记录（导入视频/字幕或载入演示场景后自动记录）</div>';
    return;
  }
  for (const s of sessions) {
    const card = document.createElement("div");
    card.className = "history-card";
    card.innerHTML = `
      <div class="history-card-main">
        <div class="history-card-name">${escapeHtml(s.fileName)}</div>
        <div class="history-card-meta">
          <span class="history-stage-badge">Stage ${s.currentStage}</span>
          <span>已攻克 ${s.masteredCount}/${s.totalChunks}</span>
          <span>🔥 薄弱 ${s.weakCount}</span>
          <span>📖 生词 ${s.vocabCount}</span>
          <span>${formatRelativeTime(s.updatedAt)}</span>
        </div>
      </div>
      <div class="vocab-card-actions">
        <button class="btn tiny accent history-resume-btn">继续学习</button>
        <button class="vocab-icon-btn del" title="删除此记录">🗑</button>
      </div>
    `;
    const resume = async () => {
      try {
        const res = await apiGetSession(s.mediaHash);
        els.historyModal.classList.add("hidden");
        if (isMacNative && res?.session) {
          await mountNativeSession(res.session, res.playablePath || null);
          showToast(
            res.playablePath ? `已恢复《${s.fileName}》及视频画面` : `已恢复《${s.fileName}》训练进度（纯音频/字幕模式）`,
            "success"
          );
        } else {
          state.hasVideoSource = false;
          state.nativeVideoActive = false;
          els.video.removeAttribute("src");
          els.synthBackdrop.classList.remove("hidden");
          mountSession(res);
          showToast(`已恢复《${s.fileName}》训练进度（如需画面可拖入原视频绑定）`, "success");
        }
      } catch (err) {
        showToast(`恢复记录失败：${err.message || err}`, "error");
      }
    };
    card.onclick = resume;
    card.querySelector(".history-resume-btn").onclick = (e) => {
      e.stopPropagation();
      resume();
    };
    card.querySelector(".vocab-icon-btn.del").onclick = async (e) => {
      e.stopPropagation();
      await apiDeleteSession(s.mediaHash);
      card.remove();
      if (!els.historyList.children.length) {
        els.historyList.innerHTML = '<div class="empty-hint">暂无持久化学习记录</div>';
      }
      showToast(`已删除《${s.fileName}》记录`, "info", 2000);
    };
    els.historyList.appendChild(card);
  }
}

if (els.historyBtn) els.historyBtn.onclick = openHistoryModal;
if (els.historyCloseBtn) els.historyCloseBtn.onclick = () => els.historyModal.classList.add("hidden");
if (els.historyModal) {
  els.historyModal.onclick = (e) => {
    if (e.target === els.historyModal) els.historyModal.classList.add("hidden");
  };
}

els.openMediaBtn.onclick = async () => {
  if (isMacNative && tauriInvoke) {
    try {
      const paths = await tauriInvoke("open_native_media_dialog", {});
      if (paths && paths.length > 0) {
        await importNativePaths(paths);
      }
    } catch (err) {
      showToast(`打开文件选择器失败：${err.message || err}`, "error");
    }
    return;
  }
  els.filePicker.click();
};

els.filePicker.onchange = (e) => handleFilesSelected(e.target.files);

els.dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  els.dropZone.classList.add("dragover");
});
els.dropZone.addEventListener("dragleave", () => els.dropZone.classList.remove("dragover"));
els.dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  els.dropZone.classList.remove("dragover");
  handleFilesSelected(e.dataTransfer.files);
});

els.demoBtn.onclick = async () => {
  state.hasVideoSource = false;
  state.nativeVideoActive = false;
  if (isMacNative && tauriInvoke) {
    tauriInvoke("native_player_unload", {}).catch(() => {});
  }
  els.video.removeAttribute("src");
  els.synthBackdrop.classList.remove("hidden");
  const session = await apiLoadSubtitle({
    fileName: "Friends.S01E01.100LS-Demo.mkv",
    subtitleRaw: DEMO_SRT,
    extHint: "srt",
    fileSize: DEMO_SRT.length,
  });
  mountSession(session);
  syncNativeVideoViewport();
};

// ============ 导出下载 (.100ls.json / Anki CSV / Markdown) ============
async function downloadTextFile(filename, content, mime = "text/plain;charset=utf-8") {
  if (isMacNative && tauriInvoke) {
    try {
      const res = await tauriInvoke("save_export_file", { defaultName: filename, content });
      if (res?.saved) {
        showToast(`已导出保存至：${res.path}`, "success", 4500);
      }
    } catch (err) {
      showToast(`导出失败：${err.message || err}`, "error", 4500);
    }
    return;
  }
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  showToast(`已导出 ${filename}`, "success");
}

els.exportJsonBtn.onclick = () => {
  if (!state.media) return showToast("请先载入视频或演示场景再导出", "info");
  const base = state.media.fileName.replace(/\.[^.]+$/, "");
  downloadTextFile(`${base}.100ls.json`, build100lsJson(state.media, state.chunks), "application/json;charset=utf-8");
};

els.exportAnkiBtn.onclick = () => {
  if (!state.media) return showToast("请先载入视频或演示场景再导出", "info");
  const base = state.media.fileName.replace(/\.[^.]+$/, "");
  downloadTextFile(`${base}_anki.csv`, "\uFEFF" + buildAnkiCsv(state.media, state.chunks, false), "text/csv;charset=utf-8");
};

els.exportMdBtn.onclick = () => {
  if (!state.media) return showToast("请先载入视频或演示场景再导出", "info");
  const base = state.media.fileName.replace(/\.[^.]+$/, "");
  downloadTextFile(`${base}_100LS精听笔记.md`, buildMarkdownNotes(state.media, state.chunks), "text/markdown;charset=utf-8");
};

// 暴露给原生 E2E 测试钩子使用
window.__ls100Debug = {
  importNativePaths,
  getState: () => ({
    mediaHash: state.media?.mediaHash,
    fileName: state.media?.fileName,
    chunkCount: state.chunks.length,
    loopState: state.loopState,
    nativeVideoActive: state.nativeVideoActive,
    stage: state.stage,
  }),
};
