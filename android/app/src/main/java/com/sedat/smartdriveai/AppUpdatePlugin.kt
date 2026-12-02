package com.sedat.smartdriveai

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * AppUpdatePlugin
 * ---------------------------------------------------------------------------
 * Uygulama içi güncelleme: GitHub'daki sürüm APK'sını indirir ve Android'in
 * paket yükleyicisini açar (kullanıcı "Yükle"ye basar - sessiz kurulum Android'de
 * yalnızca sistem/cihaz sahibi uygulamalara açıktır).
 *
 * GÜVENLİK: Yalnızca bu deponun sürüm adresinden indirmeye izin verilir; ayrıca
 * Android, yeni APK'nın MEVCUT uygulamayla AYNI imzayla imzalanmasını şart koşar
 * (CI sabit debug.keystore kullanır), farklı imzalı bir dosya kurulmaz.
 * ---------------------------------------------------------------------------
 */
@CapacitorPlugin(name = "AppUpdate")
class AppUpdatePlugin : Plugin() {

    companion object {
        private const val ALLOWED_PREFIX = "https://github.com/YonetimMerkezi/arac-asistan/releases/download/"
        private const val MIN_APK_BYTES = 1_000_000L
    }

    /** Yüklü sürümün kodu/adı (JS tarafındaki derleme numarasının native karşılığı). */
    @PluginMethod
    fun getInfo(call: PluginCall) {
        try {
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            val result = JSObject()
            @Suppress("DEPRECATION")
            result.put("versionCode", if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong())
            result.put("versionName", info.versionName ?: "")
            call.resolve(result)
        } catch (e: Exception) {
            call.reject("Sürüm bilgisi okunamadı: ${e.message}", e)
        }
    }

    /** Bu uygulamanın "bilinmeyen kaynaklardan uygulama yükleme" izni var mı? */
    @PluginMethod
    fun canInstall(call: PluginCall) {
        val result = JSObject()
        result.put("allowed", Build.VERSION.SDK_INT < 26 || context.packageManager.canRequestPackageInstalls())
        call.resolve(result)
    }

    /** Sistem ayarlarındaki "bu kaynaktan yüklemeye izin ver" sayfasını açar. */
    @PluginMethod
    fun openInstallSettings(call: PluginCall) {
        try {
            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            call.resolve()
        } catch (e: Exception) {
            call.reject("Ayarlar açılamadı: ${e.message}", e)
        }
    }

    /** APK'yı indirir (ilerleme olayı yayar) ve yükleyiciyi açar. */
    @PluginMethod
    fun downloadAndInstall(call: PluginCall) {
        val url = call.getString("url")
        if (url.isNullOrEmpty() || !url.startsWith(ALLOWED_PREFIX)) {
            call.reject("Geçersiz güncelleme adresi")
            return
        }
        if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
            call.reject("Yükleme izni gerekli", "NEEDS_PERMISSION")
            return
        }

        Thread {
            try {
                val dir = File(context.cacheDir, "updates")
                dir.mkdirs()
                dir.listFiles()?.forEach { it.delete() }
                val file = File(dir, "update.apk")

                val connection = URL(url).openConnection() as HttpURLConnection
                connection.connectTimeout = 15000
                connection.readTimeout = 30000
                connection.instanceFollowRedirects = true
                connection.connect()
                if (connection.responseCode != 200) {
                    call.reject("İndirme başarısız: HTTP ${connection.responseCode}")
                    return@Thread
                }

                val total = connection.contentLengthLong
                var downloaded = 0L
                var lastPercent = -1
                connection.inputStream.use { input ->
                    file.outputStream().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            downloaded += read
                            if (total > 0) {
                                val percent = (downloaded * 100 / total).toInt()
                                if (percent != lastPercent) {
                                    lastPercent = percent
                                    val progress = JSObject()
                                    progress.put("percent", percent)
                                    progress.put("downloaded", downloaded)
                                    progress.put("total", total)
                                    notifyListeners("progress", progress)
                                }
                            }
                        }
                    }
                }

                if (downloaded < MIN_APK_BYTES || (total > 0 && downloaded != total)) {
                    file.delete()
                    call.reject("İndirilen dosya eksik veya bozuk")
                    return@Thread
                }

                val uri = FileProvider.getUriForFile(context, "${context.packageName}.updatefileprovider", file)
                val intent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(intent)

                val result = JSObject()
                result.put("installerOpened", true)
                call.resolve(result)
            } catch (e: Exception) {
                call.reject("Güncelleme indirilemedi: ${e.message}", e)
            }
        }.start()
    }
}
