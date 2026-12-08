package com.aaron.ls100.tv.ui

import android.graphics.Bitmap
import android.view.KeyEvent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.scale
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import com.aaron.ls100.tv.data.db.TvChunkView
import com.aaron.ls100.tv.player.LoopMachineState
import com.aaron.ls100.tv.player.TvLoopPlayerController
import com.aaron.ls100.tv.player.TvSubtitleLevel

/**
 * Android TV 客厅大屏影子跟读主界面
 * 严格实现遥控器五向十字键（D-Pad）盲操闭环（含短按与 >450ms 长按全局动作）
 */
@Composable
fun TvPlayerScreen(
    mediaTitle: String,
    chunks: List<TvChunkView>,
    activeIndex: Int,
    controller: TvLoopPlayerController,
    lanPushUrl: String,
    qrBitmap: Bitmap?,
    onSelectChunk: (Int) -> Unit,
    onToggleWeakFlag: (TvChunkView) -> Unit,
) {
    val loopState by controller.loopState.collectAsState()
    val infiniteLoop by controller.infiniteAbLoop.collectAsState()
    val subLevel by controller.subtitleLevel.collectAsState()
    val speed by controller.playbackSpeed.collectAsState()

    var showMenuBar by remember { mutableStateOf(false) }
    var showQrModal by remember { mutableStateOf(chunks.isEmpty()) }
    var resizeMode by remember { mutableIntStateOf(AspectRatioFrameLayout.RESIZE_MODE_FIT) }
    var toastText by remember { mutableStateOf("按遥控器左右键切换对白块，上下键切换字幕显隐，OK键暂停/重听") }
    var keyDownTimestamp by remember { mutableLongStateOf(0L) }

    val rootFocus = remember { FocusRequester() }
    val currentChunk = chunks.getOrNull(activeIndex)

    LaunchedEffect(Unit) {
        rootFocus.requestFocus()
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFF06080C))
            .focusRequester(rootFocus)
            .focusable()
            .onPreviewKeyEvent { event ->
                val native = event.nativeKeyEvent
                val code = native.keyCode
                if (native.action == KeyEvent.ACTION_DOWN) {
                    if (native.repeatCount == 0) {
                        keyDownTimestamp = System.currentTimeMillis()
                    }
                    return@onPreviewKeyEvent false
                }
                if (native.action == KeyEvent.ACTION_UP) {
                    val heldMs = System.currentTimeMillis() - keyDownTimestamp
                    val isLong = heldMs >= 450L

                    when (code) {
                        KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER -> {
                            if (showMenuBar || showQrModal) return@onPreviewKeyEvent false
                            if (isLong) {
                                val enabled = controller.toggleInfiniteAbLoop()
                                toastText = if (enabled) "A-B 无限循环已开启" else "A-B 无限循环已关闭（顺序连续播放）"
                            } else {
                                controller.onCenterConfirmPressed()
                                toastText = if (loopState == LoopMachineState.PAUSED) "重新播发当前片段" else "已强制暂停跟读"
                            }
                            return@onPreviewKeyEvent true
                        }
                        KeyEvent.KEYCODE_DPAD_LEFT -> {
                            if (showMenuBar || showQrModal) return@onPreviewKeyEvent false
                            if (isLong) {
                                controller.freeSeekDelta(-5000L)
                                toastText = "⏪ 后退 5 秒自由寻道"
                            } else if (activeIndex > 0) {
                                onSelectChunk(activeIndex - 1)
                                toastText = "⏮ 上一段 Dialogue Chunk (${activeIndex}/${chunks.size})"
                            }
                            return@onPreviewKeyEvent true
                        }
                        KeyEvent.KEYCODE_DPAD_RIGHT -> {
                            if (showMenuBar || showQrModal) return@onPreviewKeyEvent false
                            if (isLong) {
                                controller.freeSeekDelta(5000L)
                                toastText = "⏩ 前进 5 秒自由寻道"
                            } else if (activeIndex + 1 < chunks.size) {
                                onSelectChunk(activeIndex + 1)
                                toastText = "⏭ 下一段 Dialogue Chunk (${activeIndex + 2}/${chunks.size})"
                            }
                            return@onPreviewKeyEvent true
                        }
                        KeyEvent.KEYCODE_DPAD_UP -> {
                            if (showMenuBar || showQrModal) return@onPreviewKeyEvent false
                            if (isLong) {
                                resizeMode = if (resizeMode == AspectRatioFrameLayout.RESIZE_MODE_FIT) {
                                    AspectRatioFrameLayout.RESIZE_MODE_ZOOM
                                } else {
                                    AspectRatioFrameLayout.RESIZE_MODE_FIT
                                }
                                toastText = "已切换视频画面比例填充模式"
                            } else {
                                controller.cycleSubtitleUp()
                                toastText = "字幕级别：${controller.subtitleLevel.value.label}"
                            }
                            return@onPreviewKeyEvent true
                        }
                        KeyEvent.KEYCODE_DPAD_DOWN -> {
                            if (showMenuBar || showQrModal) return@onPreviewKeyEvent false
                            if (isLong) {
                                currentChunk?.let {
                                    onToggleWeakFlag(it)
                                    toastText = "🔥 已更新当前句「薄弱句集训营」标记"
                                }
                            } else {
                                controller.cycleSubtitleDown()
                                toastText = "字幕级别：${controller.subtitleLevel.value.label}"
                            }
                            return@onPreviewKeyEvent true
                        }
                        KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_BOOKMARK -> {
                            showMenuBar = !showMenuBar
                            if (!showMenuBar) rootFocus.requestFocus()
                            return@onPreviewKeyEvent true
                        }
                        KeyEvent.KEYCODE_BACK -> {
                            if (showQrModal || showMenuBar) {
                                showQrModal = false
                                showMenuBar = false
                                rootFocus.requestFocus()
                                return@onPreviewKeyEvent true
                            }
                        }
                    }
                }
                false
            }
    ) {
        // 底层 Media3 视频渲染层
        AndroidView(
            factory = { ctx ->
                PlayerView(ctx).apply {
                    useController = false
                    player = controller.exoPlayer
                }
            },
            update = { view ->
                view.resizeMode = resizeMode
            },
            modifier = Modifier.fillMaxSize()
        )

        // 顶部客厅 HUD 状态胶片条
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(
                    Brush.verticalGradient(
                        listOf(Color(0xCC06080C), Color.Transparent)
                    )
                )
                .padding(horizontal = 42.dp, vertical = 24.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column {
                Text(
                    text = "100LS TV · $mediaTitle",
                    color = Color.White,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.Bold
                )
                Spacer(modifier = Modifier.height(4.dp))
                Text(
                    text = toastText,
                    color = Color(0xFF94A3B8),
                    fontSize = 14.sp
                )
            }

            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                StatusChip(
                    text = if (infiniteLoop) "∞ 片段无限循环" else "→ 连续播放",
                    accent = Color(0xFF38BDF8)
                )
                StatusChip(
                    text = "${speed}x 保调",
                    accent = Color(0xFF4ADE80)
                )
                StatusChip(
                    text = loopState.name,
                    accent = Color(0xFFF59E0B)
                )
            }
        }

        // 底部大字号远场跟读字幕区（3米沙发视距优化）
        if (currentChunk != null) {
            Column(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .background(
                        Brush.verticalGradient(
                            listOf(Color.Transparent, Color(0xE606080C))
                        )
                    )
                    .padding(horizontal = 64.dp, vertical = 38.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = "Scene ${currentChunk.sceneIndex} · Chunk ${currentChunk.chunkIndex}/${chunks.size}",
                        color = Color(0xFF38BDF8),
                        fontSize = 15.sp,
                        fontFamily = FontFamily.Monospace
                    )
                    if (currentChunk.isFlaggedHard) {
                        StatusChip(text = "🔥 薄弱重点句", accent = Color(0xFFF59E0B))
                    }
                }

                Spacer(modifier = Modifier.height(10.dp))

                when (subLevel) {
                    TvSubtitleLevel.NONE -> {
                        Text(
                            text = "🎙️ 盲听影子跟读中（按 ↑ / ↓ 键随时呼出英文字幕）",
                            color = Color(0xFF64748B),
                            fontSize = 20.sp
                        )
                    }
                    TvSubtitleLevel.EN_ONLY, TvSubtitleLevel.BILINGUAL -> {
                        Text(
                            text = currentChunk.enText,
                            color = Color.White,
                            fontSize = 32.sp,
                            lineHeight = 42.sp,
                            fontWeight = FontWeight.SemiBold,
                            textAlign = TextAlign.Center
                        )
                        if (subLevel == TvSubtitleLevel.BILINGUAL && !currentChunk.cnText.isNullOrBlank()) {
                            Spacer(modifier = Modifier.height(8.dp))
                            Text(
                                text = currentChunk.cnText,
                                color = Color(0xFFCBD5E1),
                                fontSize = 23.sp,
                                textAlign = TextAlign.Center
                            )
                        }
                    }
                }
            }
        }

        // Menu 键呼出底部遥控快捷控制栏（带 Compose TV 焦点外发光缩放吸附动画）
        AnimatedVisibility(
            visible = showMenuBar,
            modifier = Modifier.align(Alignment.BottomCenter)
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color(0xF211161F))
                    .padding(horizontal = 48.dp, vertical = 22.dp),
                horizontalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterHorizontally)
            ) {
                TvGlowButton("切换倍速 (${speed}x)") { controller.cycleSpeed() }
                TvGlowButton("字幕: ${subLevel.label}") { controller.cycleSubtitleUp() }
                TvGlowButton(if (infiniteLoop) "关闭无限循环" else "开启无限循环") {
                    controller.toggleInfiniteAbLoop()
                }
                TvGlowButton("📱 手机扫码传片/.100ls.json") {
                    showQrModal = true
                    showMenuBar = false
                }
            }
        }

        // 手机局域网扫码推送弹窗
        if (showQrModal) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color(0xD905070B)),
                contentAlignment = Alignment.Center
            ) {
                Column(
                    modifier = Modifier
                        .width(560.dp)
                        .background(Color(0xFF11161F), RoundedCornerShape(18.dp))
                        .border(1.dp, Color(0xFF263348), RoundedCornerShape(18.dp))
                        .padding(32.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Text(
                        text = "手机扫码 · 局域网秒传视频与 .100ls.json",
                        color = Color(0xFF38BDF8),
                        fontSize = 22.sp,
                        fontWeight = FontWeight.Bold
                    )
                    Spacer(modifier = Modifier.height(10.dp))
                    Text(
                        text = "手机与电视连接同一 Wi-Fi，扫码即可把视频、.srt/.ass 字幕或电脑校准好的 .100ls.json 推送至电视",
                        color = Color(0xFF94A3B8),
                        fontSize = 15.sp,
                        textAlign = TextAlign.Center
                    )
                    Spacer(modifier = Modifier.height(20.dp))
                    if (qrBitmap != null) {
                        Image(
                            bitmap = qrBitmap.asImageBitmap(),
                            contentDescription = "LAN Upload QR",
                            modifier = Modifier
                                .size(220.dp)
                                .background(Color.White, RoundedCornerShape(12.dp))
                                .padding(10.dp)
                        )
                    }
                    Spacer(modifier = Modifier.height(14.dp))
                    Text(
                        text = lanPushUrl,
                        color = Color.White,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 17.sp
                    )
                    Spacer(modifier = Modifier.height(20.dp))
                    TvGlowButton("关闭弹窗（开始内置演示跟读）") {
                        showQrModal = false
                        rootFocus.requestFocus()
                    }
                }
            }
        }
    }
}

@Composable
private fun StatusChip(text: String, accent: Color) {
    Surface(
        color = accent.copy(alpha = 0.16f),
        shape = RoundedCornerShape(8.dp),
        border = BorderStroke(1.dp, accent.copy(alpha = 0.45f))
    ) {
        Text(
            text = text,
            color = accent,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
        )
    }
}

@Composable
private fun TvGlowButton(label: String, onClick: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val scale by animateFloatAsState(targetValue = if (focused) 1.07f else 1.0f, label = "tvFocusScale")

    Surface(
        onClick = onClick,
        color = if (focused) Color(0xFF0284C7) else Color(0xFF1A2230),
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(
            width = if (focused) 2.dp else 1.dp,
            color = if (focused) Color(0xFF7DD3FC) else Color(0xFF334155)
        ),
        modifier = Modifier
            .scale(scale)
            .onFocusChanged { focused = it.isFocused }
    ) {
        Text(
            text = label,
            color = Color.White,
            fontSize = 15.sp,
            fontWeight = if (focused) FontWeight.Bold else FontWeight.Medium,
            modifier = Modifier.padding(horizontal = 18.dp, vertical = 11.dp)
        )
    }
}
