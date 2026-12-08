package com.aaron.ls100.tv.lan

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.PartData
import io.ktor.http.content.forEachPart
import io.ktor.http.content.streamProvider
import io.ktor.server.application.call
import io.ktor.server.cio.CIO
import io.ktor.server.engine.ApplicationEngine
import io.ktor.server.engine.embeddedServer
import io.ktor.server.request.receiveMultipart
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import java.io.File
import java.net.NetworkInterface

/**
 * 电视端常驻微型局域网 HTTP 推送服务（基于 Ktor-CIO）
 * 手机在同一 Wi-Fi 下扫码即可直接上传离线视频、.srt/.ass 外挂字幕或桌面端导出的 .100ls.json 进度包
 */
class LanPushServer(
    private val context: Context,
    private val port: Int = 10086,
    private val onFileReceived: (File) -> Unit,
) {
    private var engine: ApplicationEngine? = null

    val mediaDir: File by lazy {
        File(context.getExternalFilesDir("media") ?: context.filesDir, "uploads").apply { mkdirs() }
    }

    fun start() {
        if (engine != null) return
        engine = embeddedServer(CIO, port = port) {
            routing {
                get("/") {
                    call.respondText(MOBILE_UPLOAD_HTML, ContentType.Text.Html)
                }
                post("/upload") {
                    val multipart = call.receiveMultipart()
                    val savedNames = mutableListOf<String>()
                    multipart.forEachPart { part ->
                        if (part is PartData.FileItem) {
                            val safeName = (part.originalFileName ?: "upload_${System.currentTimeMillis()}")
                                .replace(Regex("[\\\\/:*?\"<>|]"), "_")
                            val dest = File(mediaDir, safeName)
                            part.streamProvider().use { input ->
                                dest.outputStream().buffered().use { output ->
                                    input.copyTo(output)
                                }
                            }
                            savedNames.add(safeName)
                            onFileReceived(dest)
                        }
                        part.dispose()
                    }
                    call.respondText(
                        "{\"ok\":true,\"files\":${savedNames.joinToString(",", "[", "]") { "\"$it\"" }}}",
                        ContentType.Application.Json,
                        HttpStatusCode.OK
                    )
                }
            }
        }.start(wait = false)
    }

    fun stop() {
        engine?.stop(500, 1000)
        engine = null
    }

    fun resolveLanUrl(): String {
        val ip = try {
            NetworkInterface.getNetworkInterfaces().toList()
                .flatMap { it.inetAddresses.toList() }
                .firstOrNull { !it.isLoopbackAddress && it.hostAddress?.contains(':') == false }
                ?.hostAddress ?: "127.0.0.1"
        } catch (_: Exception) {
            "127.0.0.1"
        }
        return "http://$ip:$port"
    }

    companion object {
        fun generateQrBitmap(content: String, sizePx: Int = 360): Bitmap {
            val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, sizePx, sizePx)
            val bmp = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
            for (x in 0 until sizePx) {
                for (y in 0 until sizePx) {
                    bmp.setPixel(x, y, if (matrix[x, y]) Color.BLACK else Color.WHITE)
                }
            }
            return bmp
        }

        private val MOBILE_UPLOAD_HTML = """
            <!DOCTYPE html>
            <html lang="zh-CN">
            <head>
              <meta charset="UTF-8" />
              <meta name="viewport" content="width=device-width, initial-scale=1.0" />
              <title>100LS TV 局域网快传</title>
              <style>
                body { font-family: -apple-system, sans-serif; background: #090c10; color: #f1f5f9; padding: 24px; text-align: center; }
                .card { max-width: 420px; margin: 20px auto; background: #11161f; border: 1px solid #263042; border-radius: 14px; padding: 24px; }
                h2 { color: #38bdf8; margin-bottom: 8px; }
                p { color: #94a3b8; font-size: 14px; line-height: 1.6; }
                input[type=file] { margin: 18px 0; width: 100%; color: #cbd5e1; }
                button { width: 100%; padding: 13px; border: none; border-radius: 9px; background: #0284c7; color: #fff; font-size: 16px; font-weight: 600; }
                #msg { margin-top: 14px; font-size: 14px; color: #4ade80; }
              </style>
            </head>
            <body>
              <div class="card">
                <h2>100LS TV 扫码快传</h2>
                <p>选择手机或电脑上的 <b>视频 (.mp4/.mkv)</b>、<b>外挂字幕 (.srt/.ass)</b> 或桌面端导出的 <b>.100ls.json</b> 伴生文件，一键推送到电视大屏。</p>
                <form id="f">
                  <input type="file" id="files" name="file" multiple required />
                  <button type="submit">立即推送至电视</button>
                </form>
                <div id="msg"></div>
              </div>
              <script>
                document.getElementById('f').onsubmit = async (e) => {
                  e.preventDefault();
                  const msg = document.getElementById('msg');
                  const fd = new FormData();
                  for (const file of document.getElementById('files').files) fd.append('file', file);
                  msg.textContent = '正在局域网高速传输中...';
                  const r = await fetch('/upload', { method: 'POST', body: fd });
                  msg.textContent = r.ok ? '推送成功！电视端已自动挂载。' : '传输失败，请重试';
                };
              </script>
            </body>
            </html>
        """.trimIndent()
    }
}
