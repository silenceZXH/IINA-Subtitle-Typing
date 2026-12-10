package com.aaron.ls100.tv;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.MediaPlayer;
import android.media.PlaybackParams;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.VideoView;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * 100LS Android TV 客厅大屏主程序
 * 完整支持遥控器五向十字键（D-Pad）短按/长按盲操、三态字幕显隐切换、Dialogue Chunk 无限循环与手机局域网快传
 */
public final class MainActivity extends Activity {
    private static final int SUB_NONE = 0;
    private static final int SUB_EN_ONLY = 1;
    private static final int SUB_BILINGUAL = 2;

    private Ls100TvDb db;
    private TvLanServer lanServer;
    private final Handler handler = new Handler(Looper.getMainLooper());

    private VideoView videoView;
    private MediaPlayer activeMediaPlayer;
    private boolean videoPrepared = false;

    private TextView titleTv;
    private TextView hintTv;
    private TextView chipLoopTv;
    private TextView chipSpeedTv;
    private TextView chipStateTv;
    private TextView chunkMetaTv;
    private TextView enSubTv;
    private TextView cnSubTv;
    private LinearLayout menuBar;
    private FrameLayout lanModal;
    private TextView lanUrlTv;

    private List<Ls100TvDb.ChunkItem> chunks = new ArrayList<>();
    private int activeIdx = 0;
    private int subtitleLevel = SUB_EN_ONLY;
    private boolean infiniteAbLoop = true;
    private String loopState = "PLAYING"; // IDLE, PLAYING, POST_ROLL, PAUSED, SEEKING
    private final float[] speedPresets = new float[]{0.75f, 0.9f, 1.0f, 1.15f, 1.25f, 1.5f};
    private int speedIdx = 2; // 1.0x
    private long timelineOffsetMs = 0L;
    private long keyDownAtMs = 0L;
    private File lastUploadedVideoFile = null;
    private int loopGeneration = 0;

    private final Runnable loopTick = new Runnable() {
        @Override
        public void run() {
            if (chunks.isEmpty()) return;
            Ls100TvDb.ChunkItem cur = chunks.get(activeIdx);
            if (videoPrepared && videoView.isPlaying()) {
                long pos = videoView.getCurrentPosition();
                long rawEnd = Math.max(cur.playStartMs() + 300L, cur.endMs + timelineOffsetMs);
                long postEnd = Math.max(rawEnd, cur.playEndMs() + timelineOffsetMs);

                if ("PLAYING".equals(loopState) && pos >= rawEnd && pos < postEnd) {
                    setLoopState("POST_ROLL");
                }
                if (pos >= postEnd && infiniteAbLoop) {
                    final int gen = loopGeneration;
                    videoView.pause();
                    setLoopState("PAUSED");
                    handler.postDelayed(() -> {
                        if (gen == loopGeneration && "PAUSED".equals(loopState) && infiniteAbLoop) {
                            seekAndPlayCurrentChunk(false);
                        }
                    }, 1200L);
                    return;
                }
            }
            handler.postDelayed(this, 45L);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        db = new Ls100TvDb(this);
        buildTvLayout();

        File uploadDir = new File(getExternalFilesDir("media") != null ? getExternalFilesDir("media") : getFilesDir(), "uploads");
        lanServer = new TvLanServer(10086, uploadDir, file -> handler.post(() -> onLanFileReceived(file)));
        lanServer.start();
        handler.postDelayed(() -> lanUrlTv.setText(lanServer.resolveLanUrl()), 180L);

        seedDefaultDemoSession();
    }

    private void buildTvLayout() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#06080C"));

        // 1. 底层视频解码视图
        videoView = new VideoView(this);
        FrameLayout.LayoutParams vLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER);
        root.addView(videoView, vLp);
        videoView.setOnPreparedListener(mp -> {
            activeMediaPlayer = mp;
            videoPrepared = true;
            applyPlaybackSpeed();
            seekAndPlayCurrentChunk(false);
        });

        // 2. 顶部客厅 HUD 状态条
        LinearLayout topHud = new LinearLayout(this);
        topHud.setOrientation(LinearLayout.HORIZONTAL);
        topHud.setPadding(dp(36), dp(22), dp(36), dp(18));
        topHud.setGravity(Gravity.CENTER_VERTICAL);

        LinearLayout titleCol = new LinearLayout(this);
        titleCol.setOrientation(LinearLayout.VERTICAL);
        titleTv = makeText("100LS TV · Friends.S01E01", 19, Color.WHITE, true);
        hintTv = makeText("遥控器：左右键切对话块 | 上下键切字幕显隐 | OK暂停/重听 | Menu菜单", 13, Color.parseColor("#94A3B8"), false);
        titleCol.addView(titleTv);
        titleCol.addView(hintTv);
        topHud.addView(titleCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        chipLoopTv = makeChip("∞ 片段无限循环", "#38BDF8");
        chipSpeedTv = makeChip("1.0x 保调", "#4ADE80");
        chipStateTv = makeChip("PLAYING", "#F59E0B");
        topHud.addView(chipLoopTv);
        topHud.addView(space(8));
        topHud.addView(chipSpeedTv);
        topHud.addView(space(8));
        topHud.addView(chipStateTv);
        root.addView(topHud, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP));

        // 3. 底部远场大字号跟读字幕区
        LinearLayout subBox = new LinearLayout(this);
        subBox.setOrientation(LinearLayout.VERTICAL);
        subBox.setGravity(Gravity.CENTER_HORIZONTAL);
        subBox.setPadding(dp(48), dp(18), dp(48), dp(34));
        subBox.setBackgroundColor(Color.parseColor("#BA06080C"));

        chunkMetaTv = makeText("Scene 1 · Chunk 1/3", 14, Color.parseColor("#38BDF8"), true);
        chunkMetaTv.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        enSubTv = makeText("", 26, Color.WHITE, true);
        enSubTv.setGravity(Gravity.CENTER);
        enSubTv.setPadding(0, dp(8), 0, dp(4));
        cnSubTv = makeText("", 19, Color.parseColor("#CBD5E1"), false);
        cnSubTv.setGravity(Gravity.CENTER);

        subBox.addView(chunkMetaTv);
        subBox.addView(enSubTv);
        subBox.addView(cnSubTv);
        root.addView(subBox, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM));

        // 4. Menu 键呼出快捷控制抽屉
        menuBar = new LinearLayout(this);
        menuBar.setOrientation(LinearLayout.HORIZONTAL);
        menuBar.setGravity(Gravity.CENTER);
        menuBar.setPadding(dp(24), dp(18), dp(24), dp(18));
        menuBar.setBackgroundColor(Color.parseColor("#F211161F"));
        menuBar.setVisibility(View.GONE);

        menuBar.addView(makeTvButton("切换倍速", v -> cycleSpeed()));
        menuBar.addView(space(12));
        menuBar.addView(makeTvButton("切换字幕级别", v -> cycleSubtitleLevel(1)));
        menuBar.addView(space(12));
        menuBar.addView(makeTvButton("开关无限循环", v -> toggleAbLoop()));
        menuBar.addView(space(12));
        menuBar.addView(makeTvButton("手机局域网快传", v -> {
            menuBar.setVisibility(View.GONE);
            lanModal.setVisibility(View.VISIBLE);
        }));
        root.addView(menuBar, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM));

        // 5. 局域网快传弹窗
        lanModal = new FrameLayout(this);
        lanModal.setBackgroundColor(Color.parseColor("#D905070B"));
        lanModal.setVisibility(View.GONE);

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setGravity(Gravity.CENTER_HORIZONTAL);
        card.setPadding(dp(28), dp(24), dp(28), dp(24));
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setColor(Color.parseColor("#11161F"));
        cardBg.setCornerRadius(dp(16));
        cardBg.setStroke(dp(1), Color.parseColor("#2A3950"));
        card.setBackground(cardBg);

        card.addView(makeText("手机/电脑局域网快传 · 秒传视频与 .100ls.json", 20, Color.parseColor("#38BDF8"), true));
        TextView desc = makeText("在同一 Wi-Fi 下使用手机浏览器访问下方地址，即可直接推送视频、.srt/.ass 字幕或桌面端导出的 .100ls.json：", 14, Color.parseColor("#94A3B8"), false);
        desc.setGravity(Gravity.CENTER);
        desc.setPadding(0, dp(10), 0, dp(14));
        card.addView(desc);

        lanUrlTv = makeText("http://127.0.0.1:10086", 22, Color.WHITE, true);
        lanUrlTv.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        lanUrlTv.setPadding(dp(18), dp(10), dp(18), dp(16));
        card.addView(lanUrlTv);

        card.addView(makeTvButton("关闭弹窗（进入遥控跟读）", v -> lanModal.setVisibility(View.GONE)));

        FrameLayout.LayoutParams cLp = new FrameLayout.LayoutParams(dp(500), ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
        lanModal.addView(card, cLp);
        root.addView(lanModal, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(root);
    }

    private void seedDefaultDemoSession() {
        String demoSrt = "1\n00:00:01,000 --> 00:00:02,000\n[Music]\n\n" +
                "2\n00:00:02,500 --> 00:00:05,300\nThere's nothing to tell! He's just some guy I work with!\n没什么好说的！他不过是个跟我一起共事的普通家伙！\n\n" +
                "3\n00:00:06,000 --> 00:00:09,600\nC'mon, you're going out with the guy! There's gotta be something wrong with him!\n得了吧，你都要跟他约会了！这人肯定有哪儿不对劲！\n\n" +
                "4\n00:00:15,200 --> 00:00:19,000\nLanguage fluency isn't about memorizing rules; it's muscle memory and reflex!\n语言的流利从来不是死记硬背语法规则，而是肌肉记忆与听觉条件反射！\n";
        List<TvSubtitleEngine.DraftChunk> drafts = TvSubtitleEngine.parseSubtitleAndChunk(demoSrt, "srt");
        chunks = db.upsertSession("demo_friends_100ls", "Friends.S01E01.100LS-Demo", demoSrt.length(), 0.0, drafts);
        activeIdx = 0;
        refreshChunkDisplay();
        handler.post(loopTick);
    }

    private void onLanFileReceived(File file) {
        try {
            String lower = file.getName().toLowerCase();
            if (lower.endsWith(".100ls.json") || lower.endsWith(".json")) {
                String raw = readUtf8(file);
                TvSubtitleEngine.ParsedPackage pkg = TvSubtitleEngine.parse100lsJsonLite(raw);
                timelineOffsetMs = Math.round(pkg.timelineOffsetMs);
                chunks = db.upsertSession(pkg.mediaHash, pkg.fileName, file.length(), pkg.timelineOffsetMs, pkg.chunks);
                activeIdx = 0;
                titleTv.setText("100LS TV · " + pkg.fileName);
                hintTv.setText("已同步导入 .100ls.json 共 " + chunks.size() + " 个对话块");
                lanModal.setVisibility(View.GONE);
                seekAndPlayCurrentChunk(false);
            } else if (lower.endsWith(".srt") || lower.endsWith(".ass") || lower.endsWith(".vtt")) {
                String raw = readUtf8(file);
                String hash = lastUploadedVideoFile != null && lastUploadedVideoFile.exists()
                        ? TvSubtitleEngine.computeMediaHash(lastUploadedVideoFile)
                        : TvSubtitleEngine.computeMediaHash(file);
                String title = lastUploadedVideoFile != null ? lastUploadedVideoFile.getName() : file.getName();
                String ext = lower.substring(lower.lastIndexOf('.') + 1);
                List<TvSubtitleEngine.DraftChunk> drafts = TvSubtitleEngine.parseSubtitleAndChunk(raw, ext);
                chunks = db.upsertSession(hash, title, file.length(), 0.0, drafts);
                activeIdx = 0;
                titleTv.setText("100LS TV · " + title);
                hintTv.setText("已挂载字幕并绑定视频，共 " + chunks.size() + " 个对话块");
                lanModal.setVisibility(View.GONE);
                seekAndPlayCurrentChunk(false);
            } else if (lower.endsWith(".mp4") || lower.endsWith(".mkv") || lower.endsWith(".webm") || lower.endsWith(".mov")) {
                lastUploadedVideoFile = file;
                videoPrepared = false;
                videoView.setVideoURI(Uri.fromFile(file));
                titleTv.setText("100LS TV · " + file.getName());
                hintTv.setText("已接收局域网视频，正在匹配同目录字幕...");
                lanModal.setVisibility(View.GONE);

                // 自动探测同目录同名 .100ls.json 或 .srt/.ass/.vtt
                String stem = file.getName().contains(".")
                        ? file.getName().substring(0, file.getName().lastIndexOf('.'))
                        : file.getName();
                File parent = file.getParentFile();
                if (parent != null) {
                    File pkgFile = new File(parent, stem + ".100ls.json");
                    if (pkgFile.exists()) {
                        TvSubtitleEngine.ParsedPackage pkg = TvSubtitleEngine.parse100lsJsonLite(readUtf8(pkgFile));
                        timelineOffsetMs = Math.round(pkg.timelineOffsetMs);
                        chunks = db.upsertSession(pkg.mediaHash, pkg.fileName, file.length(), pkg.timelineOffsetMs, pkg.chunks);
                        activeIdx = 0;
                        refreshChunkDisplay();
                        return;
                    }
                    for (String ext : new String[]{"srt", "ass", "ssa", "vtt"}) {
                        File subFile = new File(parent, stem + "." + ext);
                        if (subFile.exists()) {
                            String hash = TvSubtitleEngine.computeMediaHash(file);
                            List<TvSubtitleEngine.DraftChunk> drafts = TvSubtitleEngine.parseSubtitleAndChunk(readUtf8(subFile), ext);
                            chunks = db.upsertSession(hash, file.getName(), file.length(), 0.0, drafts);
                            activeIdx = 0;
                            refreshChunkDisplay();
                            return;
                        }
                    }
                }
            }
        } catch (Exception e) {
            hintTv.setText("解析上传文件失败: " + e.getMessage());
        }
    }

    private static String readUtf8(File f) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) sb.append(line).append('\n');
        }
        return sb.toString();
    }

    // ============ 遥控器五向十字键（D-Pad）完整盲操实现 ============
    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        int code = event.getKeyCode();
        if (lanModal.getVisibility() == View.VISIBLE || menuBar.getVisibility() == View.VISIBLE) {
            if (event.getAction() == KeyEvent.ACTION_UP && code == KeyEvent.KEYCODE_BACK) {
                lanModal.setVisibility(View.GONE);
                menuBar.setVisibility(View.GONE);
                return true;
            }
            if (code == KeyEvent.KEYCODE_MENU && event.getAction() == KeyEvent.ACTION_UP) {
                menuBar.setVisibility(View.GONE);
                return true;
            }
            return super.dispatchKeyEvent(event);
        }

        if (event.getAction() == KeyEvent.ACTION_DOWN) {
            if (event.getRepeatCount() == 0) keyDownAtMs = System.currentTimeMillis();
            if (isDpadManagedKey(code)) return true;
        } else if (event.getAction() == KeyEvent.ACTION_UP && isDpadManagedKey(code)) {
            boolean isLong = (System.currentTimeMillis() - keyDownAtMs) >= 450L;
            handleDpadAction(code, isLong);
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    private static boolean isDpadManagedKey(int code) {
        return code == KeyEvent.KEYCODE_DPAD_CENTER ||
               code == KeyEvent.KEYCODE_ENTER ||
               code == KeyEvent.KEYCODE_DPAD_LEFT ||
               code == KeyEvent.KEYCODE_DPAD_RIGHT ||
               code == KeyEvent.KEYCODE_DPAD_UP ||
               code == KeyEvent.KEYCODE_DPAD_DOWN ||
               code == KeyEvent.KEYCODE_MENU;
    }

    private void handleDpadAction(int code, boolean isLong) {
        if (code == KeyEvent.KEYCODE_MENU) {
            menuBar.setVisibility(View.VISIBLE);
            menuBar.getChildAt(0).requestFocus();
            return;
        }
        if (chunks.isEmpty()) return;

        if (code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER) {
            if (isLong) {
                toggleAbLoop();
            } else if ("PAUSED".equals(loopState)) {
                seekAndPlayCurrentChunk(true);
                hintTv.setText("立即重播当前 Dialogue Chunk");
            } else {
                loopGeneration++;
                handler.removeCallbacks(loopTick);
                if (videoPrepared) videoView.pause();
                setLoopState("PAUSED");
                hintTv.setText("已强制暂停当前片段，按 OK 键重听");
            }
        } else if (code == KeyEvent.KEYCODE_DPAD_LEFT) {
            if (isLong && videoPrepared) {
                videoView.seekTo(Math.max(0, videoView.getCurrentPosition() - 5000));
                hintTv.setText("⏪ 后退 5 秒自由寻道");
            } else if (activeIdx > 0) {
                activeIdx--;
                seekAndPlayCurrentChunk(false);
                refreshChunkDisplay();
                hintTv.setText("⏮ 回退至上一对话块 (" + (activeIdx + 1) + "/" + chunks.size() + ")");
            }
        } else if (code == KeyEvent.KEYCODE_DPAD_RIGHT) {
            if (isLong && videoPrepared) {
                videoView.seekTo(videoView.getCurrentPosition() + 5000);
                hintTv.setText("⏩ 前进 5 秒自由寻道");
            } else if (activeIdx + 1 < chunks.size()) {
                activeIdx++;
                seekAndPlayCurrentChunk(false);
                refreshChunkDisplay();
                hintTv.setText("⏭ 进入下一对话块 (" + (activeIdx + 1) + "/" + chunks.size() + ")");
            }
        } else if (code == KeyEvent.KEYCODE_DPAD_UP) {
            cycleSubtitleLevel(1);
        } else if (code == KeyEvent.KEYCODE_DPAD_DOWN) {
            if (isLong) {
                Ls100TvDb.ChunkItem cur = chunks.get(activeIdx);
                cur.isFlaggedHard = db.toggleWeakFlag(cur.id);
                refreshChunkDisplay();
                hintTv.setText(cur.isFlaggedHard ? "🔥 已将当前句加入薄弱句集训营" : "已取消当前句薄弱标记");
            } else {
                cycleSubtitleLevel(-1);
            }
        }
    }

    private void toggleAbLoop() {
        infiniteAbLoop = !infiniteAbLoop;
        chipLoopTv.setText(infiniteAbLoop ? "∞ 片段无限循环" : "→ 顺序连续播放");
        hintTv.setText(infiniteAbLoop ? "已开启单段 A-B 无限循环" : "已关闭无限循环");
    }

    private void cycleSubtitleLevel(int step) {
        subtitleLevel = (subtitleLevel + step + 3) % 3;
        String name = subtitleLevel == SUB_NONE ? "纯无字幕（盲听跟读）"
                : (subtitleLevel == SUB_EN_ONLY ? "仅英文字幕" : "中英双语对照");
        hintTv.setText("字幕显示级别：" + name);
        refreshChunkDisplay();
    }

    private void cycleSpeed() {
        speedIdx = (speedIdx + 1) % speedPresets.length;
        float spd = speedPresets[speedIdx];
        chipSpeedTv.setText(spd + "x 保调");
        hintTv.setText("播放倍速切换为 " + spd + "x（基频不变调）");
        applyPlaybackSpeed();
    }

    private void applyPlaybackSpeed() {
        if (activeMediaPlayer != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                PlaybackParams params = activeMediaPlayer.getPlaybackParams();
                params.setSpeed(speedPresets[speedIdx]);
                params.setPitch(1.0f);
                activeMediaPlayer.setPlaybackParams(params);
            } catch (Exception ignored) {}
        }
    }

    private void seekAndPlayCurrentChunk(boolean isManualReplay) {
        if (chunks.isEmpty()) return;
        loopGeneration++;
        handler.removeCallbacks(loopTick);
        Ls100TvDb.ChunkItem cur = chunks.get(activeIdx);
        if (isManualReplay) {
            db.incrementPlayCount(cur.id);
            cur.playCount++;
            if (cur.playCount > 3) cur.isFlaggedHard = true;
        }

        setLoopState("SEEKING");
        if (videoPrepared) {
            long start = Math.max(0L, cur.playStartMs() + timelineOffsetMs);
            videoView.seekTo((int) start);
            videoView.start();
        }
        setLoopState("PLAYING");
        refreshChunkDisplay();
        handler.post(loopTick);
    }

    private void setLoopState(String s) {
        loopState = s;
        chipStateTv.setText(s);
    }

    private void refreshChunkDisplay() {
        if (chunks.isEmpty()) return;
        Ls100TvDb.ChunkItem cur = chunks.get(activeIdx);
        String weakBadge = cur.isFlaggedHard ? "  🔥[薄弱重点句]" : "";
        String mergedBadge = cur.isMerged ? "  [智能合并块]" : "";
        chunkMetaTv.setText("Scene " + cur.sceneIndex + " · Chunk " + cur.chunkIndex + "/" + chunks.size() + mergedBadge + weakBadge);

        if (subtitleLevel == SUB_NONE) {
            enSubTv.setText("🎙️ 盲听影子跟读中（按 ↑/↓ 键随时显隐字幕）");
            enSubTv.setTextColor(Color.parseColor("#64748B"));
            cnSubTv.setVisibility(View.GONE);
        } else if (subtitleLevel == SUB_EN_ONLY) {
            enSubTv.setText(cur.enText);
            enSubTv.setTextColor(Color.WHITE);
            cnSubTv.setVisibility(View.GONE);
        } else {
            enSubTv.setText(cur.enText);
            enSubTv.setTextColor(Color.WHITE);
            if (cur.cnText != null && !cur.cnText.isEmpty()) {
                cnSubTv.setText(cur.cnText);
                cnSubTv.setVisibility(View.VISIBLE);
            } else {
                cnSubTv.setVisibility(View.GONE);
            }
        }
    }

    private TextView makeText(String txt, int sp, int color, boolean bold) {
        TextView tv = new TextView(this);
        tv.setText(txt);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        tv.setTextColor(color);
        if (bold) tv.setTypeface(Typeface.DEFAULT_BOLD);
        return tv;
    }

    private TextView makeChip(String txt, String hexColor) {
        TextView tv = makeText(txt, 12, Color.parseColor(hexColor), true);
        tv.setPadding(dp(10), dp(5), dp(10), dp(5));
        GradientDrawable gd = new GradientDrawable();
        gd.setColor(Color.parseColor("#22000000"));
        gd.setCornerRadius(dp(7));
        gd.setStroke(dp(1), Color.parseColor(hexColor));
        tv.setBackground(gd);
        return tv;
    }

    private Button makeTvButton(String label, View.OnClickListener onClick) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(Color.WHITE);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        b.setPadding(dp(18), dp(10), dp(18), dp(10));
        b.setFocusable(true);
        GradientDrawable normal = new GradientDrawable();
        normal.setColor(Color.parseColor("#1B2434"));
        normal.setCornerRadius(dp(9));
        normal.setStroke(dp(1), Color.parseColor("#334155"));
        b.setBackground(normal);
        b.setOnFocusChangeListener((v, hasFocus) -> {
            GradientDrawable gd = new GradientDrawable();
            gd.setColor(Color.parseColor(hasFocus ? "#0284C7" : "#1B2434"));
            gd.setCornerRadius(dp(9));
            gd.setStroke(dp(hasFocus ? 2 : 1), Color.parseColor(hasFocus ? "#7DD3FC" : "#334155"));
            v.setBackground(gd);
            v.setScaleX(hasFocus ? 1.06f : 1.0f);
            v.setScaleY(hasFocus ? 1.06f : 1.0f);
        });
        b.setOnClickListener(onClick);
        return b;
    }

    private View space(int dpVal) {
        View v = new View(this);
        v.setLayoutParams(new LinearLayout.LayoutParams(dp(dpVal), dp(1)));
        return v;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        if (lanServer != null) lanServer.stop();
        if (db != null) db.close();
        super.onDestroy();
    }
}
