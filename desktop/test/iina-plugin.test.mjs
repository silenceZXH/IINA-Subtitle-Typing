import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function createMockIinaHost(filesMap = {}) {
  const events = {};
  const menus = [];
  const overlayHandlers = {};
  const windowHandlers = {};
  const overlayOutbox = [];
  const windowOutbox = [];
  const mpvProps = {
    "sub-visibility": true,
    "sub-text": "",
    "sub-start": 1.0,
    "sub-end": 3.0,
  };
  const osdLog = [];

  const host = {
    events,
    menus,
    overlayHandlers,
    windowHandlers,
    overlayOutbox,
    windowOutbox,
    mpvProps,
    osdLog,
    iina: {
      preferences: {
        get(k) {
          const map = { abPauseDuration: 0.5, abExtendDuration: 1.0, abGapThreshold: 1.0, abShortSubThreshold: 1.5 };
          return map[k];
        },
      },
      core: {
        status: {
          url: "file:///Movies/Friends.S01E01.mkv",
          title: "Friends.S01E01.mkv",
          position: 0.0,
          duration: 30.0,
          paused: false,
        },
        subtitle: { tracks: [] },
        pause() { this.status.paused = true; },
        resume() { this.status.paused = false; },
        seekTo(t) { this.status.position = t; },
        osd(msg) { osdLog.push(msg); },
      },
      mpv: {
        getFlag(k) { return !!mpvProps[k]; },
        getString(k) { return String(mpvProps[k] ?? ""); },
        getNumber(k) { return Number(mpvProps[k] ?? 0); },
        set(k, v) { mpvProps[k] = v; },
      },
      file: {
        async read(p) {
          if (p in filesMap) return filesMap[p];
          throw new Error("ENOENT: " + p);
        },
      },
      overlay: {
        visible: false,
        loadFile() {},
        setClickable() {},
        show() { this.visible = true; },
        hide() { this.visible = false; },
        postMessage(name, data) { overlayOutbox.push({ name, data }); },
        onMessage(name, fn) {
          overlayHandlers[name] = overlayHandlers[name] || [];
          overlayHandlers[name].push(fn);
        },
      },
      standaloneWindow: {
        opened: false,
        loadFile() {},
        setProperty() {},
        open() { this.opened = true; },
        close() { this.opened = false; },
        postMessage(name, data) { windowOutbox.push({ name, data }); },
        onMessage(name, fn) {
          windowHandlers[name] = windowHandlers[name] || [];
          windowHandlers[name].push(fn);
        },
      },
      menu: {
        item(title, cb) { return { title, cb }; },
        addItem(item) { menus.push(item); },
      },
      event: {
        on(name, cb) { events[name] = cb; },
      },
      console: { log() {} },
    },
  };
  return host;
}

test("IINA Plugin E2E: ASS parsing, typing state machine, blind sub-visibility, mode switch no duplicate listeners", async () => {
  const sampleAss = `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,[Music]
Dialogue: 0,0:00:02.50,0:00:05.00,Default,,0,0,0,,{\\an8}<i>Hello, Ross!</i>\\N你好，罗斯！
Dialogue: 0,0:00:06.00,0:00:08.50,Default,,0,0,0,,How are you doing?\\N你最近怎么样？
`;
  const host = createMockIinaHost({
    "/Movies/Friends.S01E01.ass": sampleAss,
  });

  const mainCode = fs.readFileSync(path.join(REPO_ROOT, "src/main.js"), "utf8");
  const ctx = vm.createContext({
    iina: host.iina,
    URL,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    parseFloat,
    isNaN,
    decodeURIComponent,
    JSON,
  });
  vm.runInContext(mainCode, ctx, { filename: "src/main.js" });

  // 1. 触发视频加载，验证 .ass 解析与 [Music] 音效剔除
  host.events["iina.file-loaded"]();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(host.osdLog.some((m) => m.includes("已加载外挂字幕 2 条 (.ass)")), "Should parse 2 valid ASS cues");

  // 2. 点击「开始打字练习」并触发 overlay-ready
  const startMenu = host.menus.find((m) => m.title === "开始打字练习");
  startMenu.cb();
  assert.equal(host.overlayHandlers["overlay-ready"].length, 1);
  host.overlayHandlers["overlay-ready"][0]();

  const loaded1 = host.overlayOutbox.at(-1);
  assert.equal(loaded1.name, "load-sentence");
  assert.equal(loaded1.data.text, "Hello, Ross!");
  assert.equal(loaded1.data.total, 2);

  // 3. 开启盲打模式：必须自动隐藏 mpv 原生字幕 (sub-visibility = false)
  const blindMenu = host.menus.find((m) => m.title === "切换盲打模式");
  blindMenu.cb();
  assert.equal(host.mpvProps["sub-visibility"], false, "Blind mode should hide native player subtitle");

  // 4. 多次切换「内嵌 <-> 独立窗口」：不得重复注册监听器
  const switchMenu = host.menus.find((m) => m.title.includes("切换输入模式"));
  switchMenu.cb(); // -> window
  switchMenu.cb(); // -> overlay
  switchMenu.cb(); // -> window
  assert.equal(host.overlayHandlers["action"].length, 1, "Overlay action handler must be registered only once");
  assert.equal(host.windowHandlers["action"].length, 1, "Window action handler must be registered only once");

  // 5. 提交第一句打对，模拟播放推进到第二句起点 (6.0s)
  host.windowHandlers["action"][0]({ type: "typed-correct", errors: 0, corrections: 1 });
  host.iina.core.status.position = 6.05;
  await new Promise((r) => setTimeout(r, 150));

  const loaded2 = host.windowOutbox.at(-1);
  assert.equal(loaded2.name, "load-sentence");
  assert.equal(loaded2.data.text, "How are you doing?");

  // 6. 提交最后一句，模拟播完触发 DONE 与恢复原生字幕显示
  host.windowHandlers["action"][0]({ type: "typed-correct", errors: 1, corrections: 1 });
  host.iina.core.status.position = 30.0;
  await new Promise((r) => setTimeout(r, 150));

  const finished = host.windowOutbox.at(-1);
  assert.equal(finished.name, "practice-finished");
  assert.ok(finished.data.accuracy > 0.9 && finished.data.accuracy < 1.0);
  assert.equal(host.mpvProps["sub-visibility"], true, "Player sub-visibility must be restored after practice finishes");
});
