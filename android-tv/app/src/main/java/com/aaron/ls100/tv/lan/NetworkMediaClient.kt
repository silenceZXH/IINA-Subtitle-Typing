package com.aaron.ls100.tv.lan

import com.hierynomus.msdtyp.AccessMask
import com.hierynomus.mssmb2.SMB2CreateDisposition
import com.hierynomus.mssmb2.SMB2ShareAccess
import com.hierynomus.smbj.SMBClient
import com.hierynomus.smbj.auth.AuthenticationContext
import com.hierynomus.smbj.share.DiskShare
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Credentials
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File
import java.util.EnumSet

data class RemoteMediaEntry(
    val name: String,
    val pathOrUrl: String,
    val isSubtitleOrConfig: Boolean,
)

/**
 * 家庭局域网 NAS 多协议访问客户端（支持 SMBv2/v3 与 WebDAV）
 */
class NetworkMediaClient(
    private val httpClient: OkHttpClient = OkHttpClient()
) {
    /** 列出 SMBv2/v3 共享目录下的视频与 .srt/.ass/.100ls.json 伴生文件 */
    suspend fun listSmbShare(
        host: String,
        shareName: String,
        folderPath: String = "",
        username: String = "guest",
        password: String = "",
        domain: String = "",
    ): List<RemoteMediaEntry> = withContext(Dispatchers.IO) {
        val entries = mutableListOf<RemoteMediaEntry>()
        SMBClient().use { client ->
            client.connect(host).use { connection ->
                val auth = AuthenticationContext(username, password.toCharArray(), domain)
                val session = connection.authenticate(auth)
                (session.connectShare(shareName) as? DiskShare)?.use { share ->
                    for (info in share.list(folderPath)) {
                        val name = info.fileName
                        if (name == "." || name == "..") continue
                        val lower = name.lowercase()
                        if (SUPPORTED_EXTENSIONS.any { lower.endsWith(it) }) {
                            val fullRel = if (folderPath.isBlank()) name else "$folderPath/$name"
                            entries.add(
                                RemoteMediaEntry(
                                    name = name,
                                    pathOrUrl = fullRel,
                                    isSubtitleOrConfig = lower.endsWith(".srt") || lower.endsWith(".ass") || lower.endsWith(".100ls.json")
                                )
                            )
                        }
                    }
                }
            }
        }
        entries
    }

    /** 拉取 SMB 伴生字幕或 .100ls.json 到本地缓存以便毫秒级解析 */
    suspend fun fetchSmbSidecarToCache(
        host: String,
        shareName: String,
        remoteRelPath: String,
        destFile: File,
        username: String = "guest",
        password: String = "",
    ): File = withContext(Dispatchers.IO) {
        SMBClient().use { client ->
            client.connect(host).use { conn ->
                val session = conn.authenticate(AuthenticationContext(username, password.toCharArray(), ""))
                (session.connectShare(shareName) as DiskShare).use { share ->
                    share.openFile(
                        remoteRelPath,
                        EnumSet.of(AccessMask.GENERIC_READ),
                        null,
                        SMB2ShareAccess.ALL,
                        SMB2CreateDisposition.FILE_OPEN,
                        null
                    ).use { remoteFile ->
                        remoteFile.inputStream.use { input ->
                            destFile.outputStream().buffered().use { output -> input.copyTo(output) }
                        }
                    }
                }
            }
        }
        destFile
    }

    /** WebDAV 目录探测（PROPFIND Depth: 1） */
    suspend fun listWebDav(
        endpointUrl: String,
        username: String? = null,
        password: String? = null,
    ): List<RemoteMediaEntry> = withContext(Dispatchers.IO) {
        val body = """<?xml version="1.0" encoding="utf-8" ?><D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>"""
            .toRequestBody("application/xml".toMediaType())
        val reqBuilder = Request.Builder()
            .url(endpointUrl)
            .method("PROPFIND", body)
            .header("Depth", "1")
        if (!username.isNullOrBlank()) {
            reqBuilder.header("Authorization", Credentials.basic(username, password.orEmpty()))
        }
        httpClient.newCall(reqBuilder.build()).execute().use { resp ->
            if (!resp.isSuccessful) return@withContext emptyList()
            val xml = resp.body?.string().orEmpty()
            val hrefRegex = Regex("<(?:d|D):href>([^<]+)</(?:d|D):href>")
            hrefRegex.findAll(xml)
                .map { java.net.URLDecoder.decode(it.groupValues[1], "UTF-8") }
                .filter { href -> SUPPORTED_EXTENSIONS.any { href.lowercase().endsWith(it) } }
                .map { href ->
                    val name = href.trimEnd('/').substringAfterLast('/')
                    RemoteMediaEntry(
                        name = name,
                        pathOrUrl = href,
                        isSubtitleOrConfig = name.endsWith(".srt", true) || name.endsWith(".ass", true) || name.endsWith(".100ls.json", true)
                    )
                }
                .toList()
        }
    }

    companion object {
        private val SUPPORTED_EXTENSIONS = listOf(".mp4", ".mkv", ".mov", ".webm", ".srt", ".ass", ".vtt", ".100ls.json")
    }
}
