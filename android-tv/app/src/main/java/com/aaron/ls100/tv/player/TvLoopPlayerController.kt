package com.aaron.ls100.tv.player

import android.content.Context
import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import com.aaron.ls100.tv.data.db.TvChunkView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

enum class LoopMachineState {
    IDLE, PLAYING, POST_ROLL, PAUSED, SEEKING
}

enum class TvSubtitleLevel(val label: String) {
    NONE("纯无字幕（盲听跟读）"),
    EN_ONLY("仅英文字幕"),
    BILINGUAL("中英双语对照");

    fun nextUp(): TvSubtitleLevel = when (this) {
        NONE -> EN_ONLY
        EN_ONLY -> BILINGUAL
        BILINGUAL -> NONE
    }

    fun nextDown(): TvSubtitleLevel = when (this) {
        BILINGUAL -> EN_ONLY
        EN_ONLY -> NONE
        NONE -> BILINGUAL
    }
}

/**
 * Android TV 媒体解码与 Dialogue Chunk 无限循环控制器
 * 启用 EXTENSION_RENDERER_MODE_PREFER 优先调用 FFmpeg 软解扩展降级处理 TrueHD/DTS 音轨
 */
@OptIn(UnstableApi::class)
class TvLoopPlayerController(
    context: Context,
    private val scope: CoroutineScope,
    private val onChunkLooped: (Long) -> Unit = {},
) {
    val exoPlayer: ExoPlayer = ExoPlayer.Builder(context)
        .setRenderersFactory(
            DefaultRenderersFactory(context)
                .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER)
                .setEnableDecoderFallback(true)
        )
        .build()

    private val _loopState = MutableStateFlow(LoopMachineState.IDLE)
    val loopState: StateFlow<LoopMachineState> = _loopState

    private val _infiniteAbLoop = MutableStateFlow(true)
    val infiniteAbLoop: StateFlow<Boolean> = _infiniteAbLoop

    private val _subtitleLevel = MutableStateFlow(TvSubtitleLevel.EN_ONLY)
    val subtitleLevel: StateFlow<TvSubtitleLevel> = _subtitleLevel

    private val _playbackSpeed = MutableStateFlow(1.0f)
    val playbackSpeed: StateFlow<Float> = _playbackSpeed

    var abPauseDurationMs: Long = 1200L
    var timelineOffsetMs: Long = 0L

    private var activeChunk: TvChunkView? = null
    private var monitorJob: Job? = null

    fun loadVideoUri(uri: Uri) {
        exoPlayer.setMediaItem(MediaItem.fromUri(uri))
        exoPlayer.prepare()
    }

    fun startChunkLoop(chunk: TvChunkView) {
        activeChunk = chunk
        monitorJob?.cancel()

        val startMs = (chunk.playStartMs + timelineOffsetMs).coerceAtLeast(0L)
        val rawEndMs = (chunk.endTimeMs + timelineOffsetMs).coerceAtLeast(startMs + 300L)
        val postRollEndMs = (chunk.playEndMs + timelineOffsetMs).coerceAtLeast(rawEndMs)

        _loopState.value = LoopMachineState.SEEKING
        exoPlayer.seekTo(startMs)
        exoPlayer.playWhenReady = true
        _loopState.value = LoopMachineState.PLAYING
        onChunkLooped(chunk.id)

        monitorJob = scope.launch {
            while (isActive) {
                val pos = exoPlayer.currentPosition
                if (_loopState.value == LoopMachineState.PLAYING && pos in rawEndMs until postRollEndMs) {
                    _loopState.value = LoopMachineState.POST_ROLL
                }
                if ((_loopState.value == LoopMachineState.PLAYING || _loopState.value == LoopMachineState.POST_ROLL) &&
                    pos >= postRollEndMs
                ) {
                    if (_infiniteAbLoop.value) {
                        exoPlayer.pause()
                        _loopState.value = LoopMachineState.PAUSED
                        delay(abPauseDurationMs)
                        if (_loopState.value == LoopMachineState.PAUSED && _infiniteAbLoop.value) {
                            _loopState.value = LoopMachineState.SEEKING
                            exoPlayer.seekTo(startMs)
                            exoPlayer.play()
                            _loopState.value = LoopMachineState.PLAYING
                            onChunkLooped(chunk.id)
                        }
                    }
                }
                delay(40L)
            }
        }
    }

    /** 遥控器 OK 键短按：播放中则强制暂停；暂停中则立即从本段起点重新播发 */
    fun onCenterConfirmPressed() {
        val chunk = activeChunk ?: return
        if (_loopState.value == LoopMachineState.PLAYING || _loopState.value == LoopMachineState.POST_ROLL) {
            monitorJob?.cancel()
            exoPlayer.pause()
            _loopState.value = LoopMachineState.PAUSED
        } else {
            startChunkLoop(chunk)
        }
    }

    /** 遥控器 OK 键长按：打开/关闭 A-B 无限循环 */
    fun toggleInfiniteAbLoop(): Boolean {
        _infiniteAbLoop.value = !_infiniteAbLoop.value
        if (!_infiniteAbLoop.value && _loopState.value == LoopMachineState.PAUSED) {
            exoPlayer.play()
            _loopState.value = LoopMachineState.PLAYING
        }
        return _infiniteAbLoop.value
    }

    fun cycleSubtitleUp() {
        _subtitleLevel.value = _subtitleLevel.value.nextUp()
    }

    fun cycleSubtitleDown() {
        _subtitleLevel.value = _subtitleLevel.value.nextDown()
    }

    /** 倍速不变调切换 (0.5x ~ 1.5x, pitch 恒定 1.0f) */
    fun cycleSpeed(): Float {
        val presets = listOf(0.75f, 0.9f, 1.0f, 1.15f, 1.25f, 1.5f)
        val nextIdx = (presets.indexOf(_playbackSpeed.value) + 1) % presets.size
        val next = presets[nextIdx]
        _playbackSpeed.value = next
        exoPlayer.playbackParameters = PlaybackParameters(next, 1.0f)
        return next
    }

    fun freeSeekDelta(deltaMs: Long) {
        val target = (exoPlayer.currentPosition + deltaMs).coerceAtLeast(0L)
        exoPlayer.seekTo(target)
    }

    fun release() {
        monitorJob?.cancel()
        exoPlayer.release()
    }
}
