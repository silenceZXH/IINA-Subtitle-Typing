package com.aaron.ls100.tv.lan

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import java.io.File

/**
 * USB 直读模式广播侦听器：U 盘插入自动扫描其中的影视与 .srt/.100ls.json 伴生文件并唤醒提示弹窗
 */
class UsbMountReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_MEDIA_MOUNTED -> {
                val mountDir = intent.data?.path?.let { File(it) } ?: return
                val discovered = mountDir.walkTopDown()
                    .maxDepth(3)
                    .filter { it.isFile && it.extension.lowercase() in setOf("mp4", "mkv", "srt", "ass", "json") }
                    .take(50)
                    .toList()
                _mountedFiles.value = discovered
            }
            Intent.ACTION_MEDIA_EJECT -> {
                _mountedFiles.value = emptyList()
            }
        }
    }

    companion object {
        private val _mountedFiles = MutableStateFlow<List<File>>(emptyList())
        val mountedFiles: StateFlow<List<File>> = _mountedFiles
    }
}
