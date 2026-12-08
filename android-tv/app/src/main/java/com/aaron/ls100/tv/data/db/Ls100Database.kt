package com.aaron.ls100.tv.data.db

import android.content.Context
import androidx.room.ColumnInfo
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.Transaction

@Entity(
    tableName = "media_records",
    indices = [Index(value = ["media_hash"], unique = true)]
)
data class MediaRecordEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    @ColumnInfo(name = "media_hash") val mediaHash: String,
    @ColumnInfo(name = "file_name") val fileName: String,
    @ColumnInfo(name = "file_size") val fileSize: Long,
    @ColumnInfo(name = "duration_ms") val durationMs: Long,
    @ColumnInfo(name = "timeline_offset_ms") val timelineOffsetMs: Double = 0.0,
    @ColumnInfo(name = "last_played_chunk_id") val lastPlayedChunkId: Long? = null,
    @ColumnInfo(name = "created_at") val createdAt: Long,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
)

@Entity(
    tableName = "subtitle_chunks",
    foreignKeys = [
        ForeignKey(
            entity = MediaRecordEntity::class,
            parentColumns = ["media_hash"],
            childColumns = ["media_hash"],
            onDelete = ForeignKey.CASCADE
        )
    ],
    indices = [Index(name = "idx_chunks_media", value = ["media_hash", "scene_index"])]
)
data class SubtitleChunkEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    @ColumnInfo(name = "media_hash") val mediaHash: String,
    @ColumnInfo(name = "scene_index") val sceneIndex: Int,
    @ColumnInfo(name = "chunk_index") val chunkIndex: Int,
    @ColumnInfo(name = "start_time_ms") val startTimeMs: Long,
    @ColumnInfo(name = "end_time_ms") val endTimeMs: Long,
    @ColumnInfo(name = "en_text") val enText: String,
    @ColumnInfo(name = "cn_text") val cnText: String? = null,
    @ColumnInfo(name = "is_merged") val isMerged: Int = 0,
)

@Entity(
    tableName = "sentence_stats",
    foreignKeys = [
        ForeignKey(
            entity = SubtitleChunkEntity::class,
            parentColumns = ["id"],
            childColumns = ["chunk_id"],
            onDelete = ForeignKey.CASCADE
        )
    ],
    indices = [
        Index(value = ["chunk_id"], unique = true),
        Index(name = "idx_stats_weak", value = ["is_flagged_hard", "is_mastered"])
    ]
)
data class SentenceStatEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    @ColumnInfo(name = "chunk_id") val chunkId: Long,
    @ColumnInfo(name = "play_count") val playCount: Int = 0,
    @ColumnInfo(name = "backspace_count") val backspaceCount: Int = 0,
    @ColumnInfo(name = "is_mastered") val isMastered: Int = 0,
    @ColumnInfo(name = "is_flagged_hard") val isFlaggedHard: Int = 0,
    @ColumnInfo(name = "last_practiced_at") val lastPracticedAt: Long? = null,
)

@Entity(
    tableName = "vocabulary_notes",
    foreignKeys = [
        ForeignKey(
            entity = SubtitleChunkEntity::class,
            parentColumns = ["id"],
            childColumns = ["chunk_id"],
            onDelete = ForeignKey.CASCADE
        )
    ],
    indices = [Index(value = ["chunk_id"])]
)
data class VocabularyNoteEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    @ColumnInfo(name = "chunk_id") val chunkId: Long,
    @ColumnInfo(name = "word") val word: String,
    @ColumnInfo(name = "phonetic") val phonetic: String? = null,
    @ColumnInfo(name = "definition") val definition: String? = null,
    @ColumnInfo(name = "context_sentence") val contextSentence: String? = null,
    @ColumnInfo(name = "created_at") val createdAt: Long,
)

data class TvChunkView(
    val id: Long,
    val sceneIndex: Int,
    val chunkIndex: Int,
    val startTimeMs: Long,
    val endTimeMs: Long,
    val enText: String,
    val cnText: String?,
    val isMerged: Boolean,
    val playCount: Int,
    val isFlaggedHard: Boolean,
) {
    val playStartMs: Long get() = (startTimeMs - 400L).coerceAtLeast(0L)
    val playEndMs: Long get() = endTimeMs + 600L
}

@Dao
interface Ls100Dao {
    @Query("SELECT * FROM media_records WHERE media_hash = :hash LIMIT 1")
    suspend fun findMedia(hash: String): MediaRecordEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertMedia(record: MediaRecordEntity): Long

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertChunk(chunk: SubtitleChunkEntity): Long

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertStat(stat: SentenceStatEntity): Long

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertVocab(note: VocabularyNoteEntity): Long

    @Query("SELECT * FROM subtitle_chunks WHERE media_hash = :hash ORDER BY chunk_index ASC")
    suspend fun listChunksRaw(hash: String): List<SubtitleChunkEntity>

    @Query("SELECT * FROM sentence_stats WHERE chunk_id = :chunkId LIMIT 1")
    suspend fun getStat(chunkId: Long): SentenceStatEntity?

    @Query("UPDATE media_records SET last_played_chunk_id = :chunkId, updated_at = :now WHERE media_hash = :hash")
    suspend fun saveLastPlayedChunk(hash: String, chunkId: Long, now: Long)

    @Transaction
    suspend fun loadHydratedChunks(hash: String): List<TvChunkView> {
        return listChunksRaw(hash).map { c ->
            val stat = getStat(c.id)
            TvChunkView(
                id = c.id,
                sceneIndex = c.sceneIndex,
                chunkIndex = c.chunkIndex,
                startTimeMs = c.startTimeMs,
                endTimeMs = c.endTimeMs,
                enText = c.enText,
                cnText = c.cnText,
                isMerged = c.isMerged != 0,
                playCount = stat?.playCount ?: 0,
                isFlaggedHard = (stat?.isFlaggedHard ?: 0) != 0,
            )
        }
    }

    @Transaction
    suspend fun toggleWeakFlag(chunkId: Long): Boolean {
        val now = System.currentTimeMillis() / 1000L
        val cur = getStat(chunkId)
        val nextFlag = if ((cur?.isFlaggedHard ?: 0) != 0) 0 else 1
        upsertStat(
            SentenceStatEntity(
                id = cur?.id ?: 0,
                chunkId = chunkId,
                playCount = cur?.playCount ?: 0,
                backspaceCount = cur?.backspaceCount ?: 0,
                isMastered = cur?.isMastered ?: 0,
                isFlaggedHard = nextFlag,
                lastPracticedAt = now,
            )
        )
        return nextFlag == 1
    }

    @Transaction
    suspend fun incrementPlayCount(chunkId: Long) {
        val now = System.currentTimeMillis() / 1000L
        val cur = getStat(chunkId)
        val nextPlays = (cur?.playCount ?: 0) + 1
        val autoHard = if (nextPlays > 3) 1 else (cur?.isFlaggedHard ?: 0)
        upsertStat(
            SentenceStatEntity(
                id = cur?.id ?: 0,
                chunkId = chunkId,
                playCount = nextPlays,
                backspaceCount = cur?.backspaceCount ?: 0,
                isMastered = cur?.isMastered ?: 0,
                isFlaggedHard = autoHard,
                lastPracticedAt = now,
            )
        )
    }
}

@Database(
    entities = [
        MediaRecordEntity::class,
        SubtitleChunkEntity::class,
        SentenceStatEntity::class,
        VocabularyNoteEntity::class,
    ],
    version = 1,
    exportSchema = false
)
abstract class Ls100Database : RoomDatabase() {
    abstract fun dao(): Ls100Dao

    companion object {
        @Volatile
        private var INSTANCE: Ls100Database? = null

        fun getInstance(context: Context): Ls100Database {
            return INSTANCE ?: synchronized(this) {
                INSTANCE ?: Room.databaseBuilder(
                    context.applicationContext,
                    Ls100Database::class.java,
                    "100ls_tv.sqlite3"
                ).build().also { INSTANCE = it }
            }
        }
    }
}
