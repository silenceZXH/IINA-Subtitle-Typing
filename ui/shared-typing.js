function initIinaTypingUI(opts) {
  const targetEl = document.getElementById("target");
  const inputEl = document.getElementById("input");
  const progressEl = document.getElementById("progress");
  const statsEl = document.getElementById("stats");
  const doneBtn = document.getElementById("done-btn");
  const doneScreen = document.getElementById("done-screen");
  const panelEl = opts.panelId ? document.getElementById(opts.panelId) : null;
  const headerEl = opts.headerId ? document.getElementById(opts.headerId) : null;

  let currentTarget = "";
  let currentIndex = -1;
  let currentTotal = 0;
  let blindMode = false;
  let correctionsCount = 0;
  let peakErrors = 0;
  let alreadySubmitted = false;
  let receivedSentence = false;
  let blindResultShown = false;

  function tokenizeComparable(str) {
    const tokens = [];
    let prevSpace = true;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (/[a-zA-Z0-9\u4e00-\u9fff\u3040-\u30ff]/.test(ch)) {
        tokens.push({ char: ch.toLowerCase(), rawIndex: i });
        prevSpace = false;
      } else if (/\s/.test(ch) && !prevSpace) {
        tokens.push({ char: " ", rawIndex: i });
        prevSpace = true;
      }
    }
    if (tokens.length > 0 && tokens[tokens.length - 1].char === " ") tokens.pop();
    return tokens;
  }

  const normalizeForCompare = (str) => tokenizeComparable(str).map((t) => t.char).join("");
  const sendAction = (type, extra) => {
    try { iina.postMessage("action", Object.assign({ type }, extra || {})); } catch (_) {}
  };

  function updateDefaultHint() {
    statsEl.innerHTML = blindMode
      ? '<span class="hint">盲打模式</span>：画面字幕已隐藏，凭听感默写后按 Enter 对答案'
      : '<span class="hint">整句打对按 Enter 放行</span>（忽略大小写与标点，Tab 重听，Shift+Enter 强制放行）';
  }

  function renderTarget(rawTyped) {
    if (blindMode) {
      targetEl.classList.add("blind");
      targetEl.textContent = "盲打模式：原句已隐藏，凭听觉记忆输入，按 Enter 查看红绿比对。";
      return;
    }
    targetEl.classList.remove("blind");
    targetEl.innerHTML = "";
    const targetTokens = tokenizeComparable(currentTarget);
    const indexMap = new Map();
    targetTokens.forEach((tok, idx) => indexMap.set(tok.rawIndex, idx));
    const normalizedTyped = normalizeForCompare(rawTyped);
    const frag = document.createDocumentFragment();
    let currentErrors = 0;

    for (let i = 0; i < currentTarget.length; i++) {
      const ch = currentTarget[i];
      if (ch === "\n") {
        frag.appendChild(document.createElement("br"));
        continue;
      }
      const span = document.createElement("span");
      if (indexMap.has(i)) {
        const tokIdx = indexMap.get(i);
        const expected = targetTokens[tokIdx].char;
        let cls = "char ";
        if (tokIdx < normalizedTyped.length) {
          if (normalizedTyped[tokIdx] === expected) cls += "correct";
          else { cls += "wrong"; currentErrors++; }
        } else {
          cls += "pending";
        }
        span.className = cls;
      } else {
        span.className = "char skip";
      }
      span.textContent = ch === " " ? "\u00A0" : ch;
      frag.appendChild(span);
    }
    targetEl.appendChild(frag);
    if (currentErrors > peakErrors) peakErrors = currentErrors;
  }

  function triggerRejectHint(msg) {
    inputEl.classList.remove("shake");
    void inputEl.offsetWidth;
    inputEl.classList.add("shake");
    statsEl.innerHTML = `<span class="warn">${msg}</span>（按 Shift+Enter 或点「${opts.skipLabel}」可强制放行）`;
  }

  function submitCorrect(forcePass) {
    if (blindMode && !blindResultShown) {
      blindResultShown = true;
      blindMode = false;
      renderTarget(inputEl.value);
      blindMode = true;
      statsEl.innerHTML = '<span class="hint">请核对红绿结果，再按一次 Enter 进入下一句</span>';
      doneBtn.textContent = "确认下一句 (Enter)";
      doneBtn.disabled = false;
      alreadySubmitted = false;
      return;
    }
    const normalizedTyped = normalizeForCompare(inputEl.value);
    const normalizedTarget = normalizeForCompare(currentTarget);
    let mismatch = Math.abs(normalizedTyped.length - normalizedTarget.length);
    const len = Math.min(normalizedTyped.length, normalizedTarget.length);
    for (let i = 0; i < len; i++) if (normalizedTyped[i] !== normalizedTarget[i]) mismatch++;

    if (!blindMode && !forcePass && normalizedTarget.length > 0 && mismatch > 0) {
      triggerRejectHint(
        normalizedTyped.length < normalizedTarget.length
          ? "句子尚未输入完整，请继续补全"
          : "还有标红字符未修正，打对后才能放行"
      );
      return;
    }
    alreadySubmitted = true;
    inputEl.disabled = true;
    doneBtn.disabled = true;
    sendAction("typed-correct", {
      index: currentIndex,
      errors: Math.max(mismatch, peakErrors),
      corrections: correctionsCount,
    });
  }

  iina.onMessage("load-sentence", (data) => {
    receivedSentence = true;
    alreadySubmitted = false;
    blindResultShown = false;
    currentTarget = data.text || "";
    currentIndex = data.index;
    currentTotal = data.total || 0;
    blindMode = !!data.blindMode;
    correctionsCount = 0;
    peakErrors = 0;

    progressEl.textContent = data.index < 0 ? "内嵌字幕模式" : `${currentIndex + 1} / ${currentTotal}`;
    updateDefaultHint();
    doneBtn.textContent = blindMode ? "查看结果 (Enter)" : opts.doneLabel;
    inputEl.disabled = false;
    inputEl.value = "";
    inputEl.focus();
    doneBtn.disabled = false;

    renderTarget("");
    doneScreen.classList.add("hidden");
    if (panelEl) panelEl.classList.remove("hidden");
    if (headerEl) headerEl.classList.remove("hidden");
    targetEl.classList.remove("hidden");
    inputEl.classList.remove("hidden");
    document.querySelector(".actions").classList.remove("hidden");
  });

  iina.onMessage("practice-finished", (data) => {
    doneScreen.classList.remove("hidden");
    document.getElementById("done-stats").textContent =
      data && data.embedded
        ? `共完成 ${data.total} 句`
        : `正确率 ${data && data.accuracy != null ? Math.round(data.accuracy * 100) : 0}% | 共 ${data.total} 句`;
    if (headerEl) headerEl.classList.add("hidden");
    targetEl.classList.add("hidden");
    inputEl.classList.add("hidden");
    document.querySelector(".actions").classList.add("hidden");
  });

  inputEl.addEventListener("input", () => renderTarget(inputEl.value));
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Backspace") correctionsCount++;
    else if (e.key === "Tab") { e.preventDefault(); sendAction("replay"); }
    else if (e.key === "Enter") { e.preventDefault(); if (!alreadySubmitted) submitCorrect(e.shiftKey); }
  });

  window.__onDone = () => { if (!alreadySubmitted) submitCorrect(false); };
  window.__onReplay = () => { sendAction("replay"); inputEl.focus(); };
  window.__onSkip = () => sendAction("skip");
  window.__onReset = () => sendAction("reset");
  window.__onPrev = () => sendAction("prev");
  window.__onNext = () => sendAction("next");
  window.__onBlind = () => { sendAction("toggle-blind"); inputEl.focus(); };
  window.__onWindowMode = () => sendAction("switch-to-window");
  window.__onOverlayMode = () => sendAction("switch-to-overlay");
  window.__onClose = () => sendAction("window-closed");

  iina.postMessage(opts.readyEvent, {});
  if (opts.focusDelay) setTimeout(() => { try { inputEl.focus(); } catch (_) {} }, opts.focusDelay);

  let requestCount = 0;
  const requestTimer = setInterval(() => {
    if (receivedSentence || ++requestCount > 8) { clearInterval(requestTimer); return; }
    iina.postMessage("request-current", {});
  }, 250);

  renderTarget("");
}
