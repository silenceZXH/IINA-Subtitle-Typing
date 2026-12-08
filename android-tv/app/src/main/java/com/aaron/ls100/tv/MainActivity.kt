package com.aaron.ls100.tv

import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.lifecycleScope
import com.aaron.ls100.tv.data.db.Ls100Database
import com.aaron.ls100.tv.data.db.MediaRecordEntity
import com.aaron.ls100.tv.data.db.SentenceStatEntity
import com.aaron.ls100.tv.data.db.SubtitleChunkEntity
import com.aaron.ls100.tv.data.db.TvChunkView
import com.aaron.ls100.tv.domain.MergedChunkDraft
import com.aaron.ls100.tv.domain.SubtitleAndChunkEngine
import com.aaron.ls100.tv.lan.LanPushServer
import com.aaron.ls100.tv.player.TvLoopPlayerController
import com.aaron.ls100.tv.ui.TvPlayerScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

class MainActivity : ComponentActivity() {
    private lateinit var db: Ls100Database
    private lateinit var playerController: TvLoopPlayerController
    private lateinit var lanServer: LanPushServer

    private var currentMediaHash by mutableStateOf("demo_friends_s01e01")
    private var mediaTitle by mutableStateOf("Friends.S01E01.100LS-TV-Demo")
    private var chunks by mutableStateOf<List<TvChunkView>>(emptyList())
    private var activeIndex by mutableIntStateOf(0)
    private var lanUrl by mutableStateOf("http://127.0.0.1:10086")
    private var qrBitmap by mutableStateOf<Bitmap?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        db = Ls100Database.getInstance(this)
        playerController = TvLoopPlayerController(
            context = this,
            scope = lifecycleScope,
            onChunkLooped = { chunkId ->
                lifecycleScope.launch(Dispatchers.IO) {
                    db.dao().incrementPlayCount(chunkId)
                }
            }
        )

        lanServer = LanPushServer(context = this, port = 10086) { uploadedFile ->
            handleUploadedLanFile(uploadedFile)
        }
        lanServer.start()
        lanUrl = lanServer.resolveLanUrl()
        qrBitmap = LanPushServer.generateQrBitmap(lanUrl)

        // 初始化默认客厅演示语料，开箱即可用遥控器体验三态字幕与无限跟读循环
        lifecycleScope.launch {
            seedDemoIfNeeded()
        }

        setContent {
            TvPlayerScreen(
                mediaTitle = mediaTitle,
                chunks = chunks,
                activeIndex = activeIndex,
                controller = playerController,
                lanPushUrl = lanUrl,
                qrBitmap = qrBitmap,
                onSelectChunk = { nextIdx ->
                    activeIndex = nextIdx.coerceIn(0, (chunks.size - 1).coerceAtLeast(0))
                    chunks.getOrNull(activeIndex)?.let { ch ->
                        playerController.startChunkLoop(ch)
                        lifecycleScope.launch(Dispatchers.IO) {
                            db.dao().saveLastPlayedChunk(
                                currentMediaHash,
                                ch.id,
                                System.currentTimeMillis() / 1000L
                            )
                        }
                    }
                },
                onToggleWeakFlag = { target ->
                    lifecycleScope.launch(Dispatchers.IO) {
                        db.dao().toggleWeakFlag(target.id)
                        val refreshed = db.dao().loadHydratedChunks(currentMediaHash)
                        withContext(Dispatchers.Main) {
                            chunks = refreshed
                        }
                    }
                }
            )
        }
    }

    private fun handleUploadedLanFile(file: File) {
        lifecycleScope.launch(Dispatchers.IO) {
            val lower = file.name.lowercase()
            when {
                lower.endsWith(".100ls.json") || lower.endsWith(".json") -> {
                    val (meta, drafts) = SubtitleAndChunkEngine.parse100lsJson(file.readText())
                    persistDraftSession(meta.mediaHash, meta.fileName, file.length(), drafts, meta.timelineOffsetMs)
                }
                lower.endsWith(".srt") || lower.endsWith(".ass") || lower.endsWith(".vtt") -> {
                    val hash = SubtitleAndChunkEngine.computeMediaHash(file)
                    val drafts = SubtitleAndChunkEngine.parseSubtitleAndChunk(file.readText(), file.extension)
                    persistDraftSession(hash, file.nameWithoutExtension, file.length(), drafts, 0.0)
                }
                lower.endsWith(".mp4") || lower.endsWith(".mkv") || lower.endsWith(".mov") || lower.endsWith(".webm") -> {
                    val hash = SubtitleAndChunkEngine.computeMediaHash(file)
                    withContext(Dispatchers.Main) {
                        mediaTitle = file.name
                        playerController.loadVideoUri(Uri.fromFile(file))
                    }
                    // 自动探测同目录同名外挂字幕或 .100ls.json
                    val jsonSidecar = File(file.parentFile, "${file.nameWithoutExtension}.100ls.json")
                    val srtSidecar = File(file.parentFile, "${file.nameWithoutExtension}.srt")
                    if (jsonSidecar.exists()) {
                        val (meta, drafts) = SubtitleAndChunkEngine.parse100lsJson(jsonSidecar.readText())
                        persistDraftSession(hash, file.name, file.length(), drafts, meta.timelineOffsetMs)
                    } else if (srtSidecar.exists()) {
                        val drafts = SubtitleAndChunkEngine.parseSubtitleAndChunk(srtSidecar.readText(), "srt")
                        persistDraftSession(hash, file.name, file.length(), drafts, 0.0)
                    }
                }
            }
        }
    }

    private suspend fun persistDraftSession(
        hash: String,
        title: String,
        size: Long,
        drafts: List<MergedChunkDraft>,
        offsetMs: Double,
    ) {
        if (drafts.isEmpty()) return
        val now = System.currentTimeMillis() / 1000L
        db.dao().upsertMedia(
            MediaRecordEntity(
                mediaHash = hash,
                fileName = title,
                fileSize = size,
                durationMs = drafts.last().endTimeMs,
                timelineOffsetMs = offsetMs,
                createdAt = now,
                updatedAt = now,
            )
        )
        if (db.dao().listChunksRaw(hash).isEmpty()) {
            for (d in drafts) {
                val cId = db.dao().insertChunk(
                    SubtitleChunkEntity(
                        mediaHash = hash,
                        sceneIndex = d.sceneIndex,
                        chunkIndex = d.chunkIndex,
                        startTimeMs = d.startTimeMs,
                        endTimeMs = d.endTimeMs,
                        enText = d.enText,
                        cnText = d.cnText,
                        isMerged = if (d.isMerged) 1 else 0,
                    )
                )
                db.dao().upsertStat(
                    SentenceStatEntity(
                        chunkId = cId,
                        isFlaggedHard = if (d.isFlaggedHard) 1 else 0,
                    )
                )
            }
        }
        val hydrated = db.dao().loadHydratedChunks(hash)
        withContext(Dispatchers.Main) {
            currentMediaHash = hash
            mediaTitle = title
            chunks = hydrated
            activeIndex = 0
            playerController.timelineOffsetMs = offsetMs.toLong()
            hydrated.firstOrNull()?.let { playerController.startChunkLoop(it) }
        }
    }

    private suspend fun seedDemoIfNeeded() = withContext(Dispatchers.IO) {
        val demoSrt = """
            1
            00:00:02,500 --> 00:00:05,300
            There's nothing to tell! He's just some guy I work with!
            没什么好说的！他不过是个跟我一起共事的普通家伙！

            2
            00:00:06,000 --> 00:00:09,600
            C'mon, you're going out with the guy! There's gotta be something wrong with him!
            得了吧，你都要跟他约会了！这人肯定有哪儿不对劲！

            3
            00:00:15,200 --> 00:00:18,800
            Language fluency isn't about memorizing rules; it's muscle memory and reflex!
            语言的流利从来不是死记硬背语法规则，而是肌肉记忆与听觉条件反射！
        """.trimIndent()
        val drafts = SubtitleAndChunkEngine.parseSubtitleAndChunk(demoSrt, "srt")
        persistDraftSession(currentMediaHash, mediaTitle, demoSrt.length.toLong(), drafts, 0.0)
    }

    override fun onDestroy() {
        lanServer.stop()
        playerController.release()
        super.onDestroy()
    }
}
