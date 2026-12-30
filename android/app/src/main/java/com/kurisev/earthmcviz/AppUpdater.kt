package com.kurisev.earthmcviz

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File
import java.net.URL

class AppUpdater(private val activity: Activity) {
    private var busy = false
    private var pending: Uri? = null

    private fun message(text: String) {
        Toast.makeText(activity, text, Toast.LENGTH_LONG).show()
    }

    @Suppress("DEPRECATION")
    private fun fetch(tag: String): Uri {
        val folder = File(activity.cacheDir, "updates").apply { mkdirs() }
        val filename = "EarthMC-Viz-$tag.apk"
        val apk = File(folder, filename)
        val url = URL("https://github.com/KuriSev/earthmc_viz/releases/download/$tag/$filename")
        val connection = url.openConnection().apply {
            connectTimeout = 15000
            readTimeout = 30000
        }
        connection.getInputStream().use { input ->
            apk.outputStream().use { output -> input.copyTo(output) }
        }
        val manager = activity.packageManager
        val current = manager.getPackageInfo(activity.packageName, PackageManager.GET_SIGNATURES)
        val update = requireNotNull(manager.getPackageArchiveInfo(apk.path, PackageManager.GET_SIGNATURES))
        require(update.packageName == current.packageName && update.versionCode > current.versionCode)
        require("v" + update.versionName == tag)
        val signatures = requireNotNull(current.signatures)
        require(signatures.isNotEmpty() && signatures.contentEquals(update.signatures))
        return FileProvider.getUriForFile(activity, activity.packageName + ".updates", apk)
    }

    fun download(tag: String) {
        if (busy) return
        busy = true
        message("正在下载 $tag…")
        Thread {
            val result = runCatching { fetch(tag) }
            activity.runOnUiThread {
                busy = false
                if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
                try {
                    pending = result.getOrThrow()
                    if (activity.packageManager.canRequestPackageInstalls()) resumeInstall()
                    else activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + activity.packageName)))
                } catch (error: Exception) {
                    pending = null
                    message("更新失败，请检查网络、版本及安装包签名。")
                }
            }
        }.start()
    }

    fun resumeInstall() {
        val uri = pending ?: return
        pending = null
        if (!activity.packageManager.canRequestPackageInstalls()) {
            message("尚未允许安装更新。")
            return
        }
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            })
        } catch (error: Exception) {
            message("无法打开系统安装程序。")
        }
    }
}
