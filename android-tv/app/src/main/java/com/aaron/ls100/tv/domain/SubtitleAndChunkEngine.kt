package com.aaron.ls100.tv.domain

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File
import java.io.RandomAccessFile

data class RawCue(
    val startMs: Long,
    val endMs: Long,
    val enText: String,
    val cnText: String?,
)

data class MergedChunkDraft(
    val sceneIndex: Int,
    val chunkIndex: Int,
    val startTimeMs: Long,
    val endTimeMs: Long,
    val enText: String,
    val cnText: String?,
    val isMerged: Boolean,
    val isFlaggedHard: Boolean = false,
)

@Serializable
data class Ls100SyncPackage(
    @SerialName("schema_version") val schemaVersion: String = "1.0.0",
    val meta: Ls100SyncMeta,
    @SerialName("training_state") val trainingState: Ls100SyncState? = null,
    val scenes: List<Ls100SyncScene> = emptyList(),
)

@Serializable
data class Ls100SyncMeta(
    @SerialName("media_hash") val mediaHash: String,
    @SerialName("file_name") val fileName: String,
    @SerialName("timeline_offset_ms") val timelineOffsetMs: Double = 0.0,
    @SerialName("total_scenes") val totalScenes: Int = 0,
    @SerialName("total_chunks") val totalChunks: Int = 0,
)

@Serializable
data class Ls100SyncState(
    @SerialName("current_stage") val currentStage: Int = 4,
    @SerialName("last_chunk_index") val lastChunkIndex: Int = 1,
)

@Serializable
data class Ls100SyncScene(
    @SerialName("scene_index") val sceneIndex: Int,
    val title: String = "",
    val chunks: List<Ls100SyncChunk> = emptyList(),
)

@Serializable
data class Ls100SyncChunk(
    @SerialName("chunk_index") val chunkIndex: Int,
    @SerialName("start_ms") val startMs: Long,
    @SerialName("end_ms") val endMs: Long,
    val en: String,
    val cn: String? = null,
    @SerialName("is_flagged_hard") val isFlaggedHard: Boolean = false,
    @SerialName("backspace_count") val backspaceCount: Int = 0,
)

object SubtitleAndChunkEngine {
    private const val SAMPLE_WINDOW = 64 * 1024
    private const val FNV_OFFSET = -0x340d631b7bdddcdbL // 0xcbf29ce484222325uL
    private const val FNV_PRIME = 0x100000001b3L

    private val jsonParser = Json { ignoreUnknownKeys = true }

    /** 头 64KB + 尾 64KB + 文件大小 64-bit FNV-1a 媒体指纹（与桌面 Rust 端完全一致） */
    fun computeMediaHash(file: File): String {
        val len = file.length()
        var hash = FNV_OFFSET
        var sizeBits = len
        repeat(8) {
            hash = (hash xor (sizeBits and 0xffL)) * FNV_PRIME
            sizeBits = sizeBits ushr 8
        }
        RandomAccessFile(file, "r").use { raf ->
            val headSize = minOf(len, SAMPLE_WINDOW.toLong()).toInt()
            val head = ByteArray(headSize)
            raf.readFully(head)
            for (b in head) {
                hash = (hash xor (b.toLong() and 0xffL)) * FNV_PRIME
            }
            if (len > SAMPLE_WINDOW) {
                raf.seek(len - SAMPLE_WINDOW)
                val tail = ByteArray(SAMPLE_WINDOW)
                val read = raf.read(tail)
                for (i in 0 until read) {
                    hash = (hash xor (tail[i].toLong() and 0xffL)) * FNV_PRIME
                }
            }
        }
        return java.lang.Long.toUnsignedString(hash, 16).padStart(16, '0')
    }

    fun parse100lsJson(rawJson: String): Pair<Ls100SyncMeta, List<MergedChunkDraft>> {
        val pkg = jsonParser.decodeFromString<Ls100SyncPackage>(rawJson)
        val list = mutableListOf<MergedChunkDraft>()
        for (sc in pkg.scenes) {
            for (ch in sc.chunks) {
                list.add(
                    MergedChunkDraft(
                        sceneIndex = sc.sceneIndex,
                        chunkIndex = ch.chunkIndex,
                        startTimeMs = ch.startMs,
                        endTimeMs = ch.endMs,
                        enText = ch.en,
                        cnText = ch.cn?.takeIf { it.isNotBlank() },
                        isMerged = false,
                        isFlaggedHard = ch.isFlaggedHard,
                    )
                )
            }
        }
        return pkg.meta to list
    }

    fun parseSubtitleAndChunk(raw: String, extHint: String = "srt"): List<MergedChunkDraft> {
        val normalized = raw.removePrefix("\uFEFF").replace("\r\n", "\n").replace('\r', '\n')
        val cues = if (extHint.endsWith("ass", true) || extHint.endsWith("ssa", true) || normalized.contains("[Events]")) {
            parseAss(normalized)
        } else {
            parseSrtOrVtt(normalized)
        }.sortedBy { it.startMs }
        return buildDialogueChunks(cues)
    }

    private fun parseTimestampMs(raw: String): Long? {
        val parts = raw.trim().replace(',', '.').split(':')
        if (parts.size !in 2..3) return null
        var sec = 0.0
        for (p in parts) {
            val v = p.toDoubleOrNull() ?: return null
            sec = sec * 60.0 + v
        }
        return kotlin.math.round(sec * 1000.0).toLong()
    }

    private fun cleanLine(line: String): String {
        val s = line
            .replace("\\h", " ")
            .replace(Regex("\\{[^}]*\\}"), "")
            .replace(Regex("<[^>]+>"), "")
            .replace(Regex("(?i)[\\[【(（]\\s*(music|applause|laughter|sighs?|groans?|音效|音乐|掌声)[^\\]】)）]*[\\]】)）]"), "")
            .replace(Regex("[♪♫♬]+"), "")
            .replace(Regex("\\s+"), " ")
            .trim()
        if (s.isEmpty() || Regex("^[\\[【(（][^\\]】)）]{1,32}[\\]】)）]$").matches(s)) return ""
        if (s.none { it.isLetterOrDigit() }) return ""
        return s
    }

    private fun splitBilingual(lines: List<String>): Pair<String, String?>? {
        val enParts = mutableListOf<String>()
        val cnParts = mutableListOf<String>()
        for (raw in lines) {
            for (sub in raw.replace("\\N", "\n").replace("\\n", "\n").lines()) {
                val cleaned = cleanLine(sub)
                if (cleaned.isEmpty()) continue
                val hasCjk = cleaned.any { it in '\u4e00'..'\u9fff' }
                val hasLatin = cleaned.any { it in 'a'..'z' || it in 'A'..'Z' }
                if (hasCjk && !hasLatin) cnParts.add(cleaned)
                else enParts.add(cleaned)
            }
        }
        if (enParts.isEmpty() && cnParts.isEmpty()) return null
        if (enParts.isEmpty()) {
            val onlyCn = cnParts.joinToString(" ")
            return onlyCn to onlyCn
        }
        return enParts.joinToString(" ") to cnParts.takeIf { it.isNotEmpty() }?.joinToString(" ")
    }

    private fun parseSrtOrVtt(content: String): List<RawCue> {
        val body = content.replaceFirst(Regex("(?i)^WEBVTT[^\\n]*\\n+"), "")
        val timeRegex = Regex("(\\d{1,2}:\\d{2}:\\d{2}[,.]\\d{1,3}|\\d{1,2}:\\d{2}[,.]\\d{1,3})\\s*-->\\s*(\\d{1,2}:\\d{2}:\\d{2}[,.]\\d{1,3}|\\d{1,2}:\\d{2}[,.]\\d{1,3})")
        val out = mutableListOf<RawCue>()
        for (block in body.split(Regex("\\n\\s*\\n"))) {
            val lines = block.lines().map { it.trim() }.filter { it.isNotEmpty() }
            if (lines.size < 2) continue
            val tIdx = lines.take(3).indexOfFirst { it.contains("-->") }
            if (tIdx == -1) continue
            val m = timeRegex.find(lines[tIdx]) ?: continue
            val start = parseTimestampMs(m.groupValues[1]) ?: continue
            val end = parseTimestampMs(m.groupValues[2]) ?: continue
            if (end <= start) continue
            val (en, cn) = splitBilingual(lines.drop(tIdx + 1)) ?: continue
            out.add(RawCue(start, end, en, cn))
        }
        return out
    }

    private fun parseAss(content: String): List<RawCue> {
        var cols = listOf("layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text")
        val out = mutableListOf<RawCue>()
        for (rawLine in content.lines()) {
            val line = rawLine.trim()
            if (line.startsWith("Format:", ignoreCase = true)) {
                cols = line.substringAfter(':').split(',').map { it.trim().lowercase() }
                continue
            }
            if (!line.startsWith("Dialogue:", ignoreCase = true)) continue
            val payload = line.substringAfter(':').trim()
            val sIdx = cols.indexOf("start")
            val eIdx = cols.indexOf("end")
            val tIdx = cols.indexOf("text")
            if (sIdx == -1 || eIdx == -1 || tIdx == -1) continue

            val parts = mutableListOf<String>()
            var cursor = 0
            for (i in 0 until cols.size - 1) {
                val comma = payload.indexOf(',', cursor)
                if (comma == -1) break
                parts.add(payload.substring(cursor, comma))
                cursor = comma + 1
            }
            parts.add(payload.substring(cursor))
            if (parts.size < cols.size) continue

            val start = parseTimestampMs(parts[sIdx]) ?: continue
            val end = parseTimestampMs(parts[eIdx]) ?: continue
            if (end <= start) continue
            val (en, cn) = splitBilingual(listOf(parts[tIdx])) ?: continue
            out.add(RawCue(start, end, en, cn))
        }
        return out
    }

    /** 智能对话合并与大幕切分（与桌面端参数严格对齐：2.2s 合并、18s/4句熔断、5.0s 切大幕） */
    fun buildDialogueChunks(cues: List<RawCue>): List<MergedChunkDraft> {
        if (cues.isEmpty()) return emptyList()
        val out = mutableListOf<MergedChunkDraft>()
        var scene = 1
        var chunkNum = 0
        var i = 0
        while (i < cues.size) {
            if (i > 0 && cues[i].startMs - cues[i - 1].endMs >= 5000L) {
                scene += 1
            }
            val start = cues[i].startMs.coerceAtLeast(0L)
            var end = cues[i].endMs
            val enList = mutableListOf(cues[i].enText)
            val cnList = mutableListOf<String>()
            cues[i].cnText?.let { cnList.add(it) }
            var count = 1

            while (i + 1 < cues.size) {
                val prev = cues[i]
                val next = cues[i + 1]
                val gap = next.startMs - prev.endMs
                if (gap >= 5000L) break

                val isShort = (prev.endMs - prev.startMs) < 800L
                if (!isShort && gap > 2200L) break
                if (next.endMs - start > 18000L || count + 1 > 4) break
                if (count >= 2 && !isShort && prev.enText.trim().lastOrNull() in listOf('.', '?', '!') && gap > 1100L) break

                i += 1
                end = maxOf(end, next.endMs)
                enList.add(next.enText)
                next.cnText?.let { cnList.add(it) }
                count += 1
            }
            chunkNum += 1
            out.add(
                MergedChunkDraft(
                    sceneIndex = scene,
                    chunkIndex = chunkNum,
                    startTimeMs = start,
                    endTimeMs = end,
                    enText = enList.joinToString(" "),
                    cnText = cnList.takeIf { it.isNotEmpty() }?.joinToString(" "),
                    isMerged = count > 1,
                )
            )
            i += 1
        }
        return out
    }
}
