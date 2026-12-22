package com.sedat.smartdriveai

import android.app.PictureInPictureParams
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import android.util.Rational
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * NavigationPipPlugin
 * ---------------------------------------------------------------------------
 * Navigasyonun uygulama dışında sürmesi: diğer uygulamaların üstünde küçük pencere
 * (Picture-in-Picture) ve pencere kapatılsa/ekran kilitlense bile konum almayı sürdüren
 * ön plan servisi. JS tarafı: core/navigation-pip.js.
 * ---------------------------------------------------------------------------
 */
@CapacitorPlugin(name = "NavigationPip")
class NavigationPipPlugin : Plugin() {

    companion object {
        /** scripts/patch-geolocation.js: bu özellik "1" iken konum eklentisi arka planda GPS'i kapatmaz. */
        private const val KEEP_LOCATION_PROPERTY = "sda.navActive"
        private const val TAG = "NavigationPip"

        @Volatile
        var navigationActive = false
            private set

        private var instance: NavigationPipPlugin? = null

        fun notifyPipChange(inPip: Boolean) {
            instance?.notifyListeners("pipChange", JSObject().put("inPip", inPip))
        }

        /** Bildirimdeki "Navigasyonu bitir" düğmesi. */
        fun notifyEndRequested() {
            instance?.notifyListeners("endNavigation", JSObject())
        }
    }

    override fun load() {
        instance = this
    }

    override fun handleOnDestroy() {
        setNavigationState(false)
        if (instance === this) instance = null
        super.handleOnDestroy()
    }

    private fun isSupported(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)

    private fun setNavigationState(active: Boolean) {
        navigationActive = active
        System.setProperty(KEEP_LOCATION_PROPERTY, if (active) "1" else "0")
    }

    private fun sendToService(action: String, text: String?, foreground: Boolean) {
        val intent = Intent(context, SmartDriveForegroundService::class.java).apply {
            this.action = action
            if (text != null) putExtra(SmartDriveForegroundService.EXTRA_STATUS_TEXT, text)
        }
        try {
            if (foreground) ContextCompat.startForegroundService(context, intent) else context.startService(intent)
        } catch (error: Exception) {
            // Servis başlatılamasa da küçük pencere çalışır; yalnızca ekran kapalıyken konum kesilebilir.
            Log.w(TAG, "Navigasyon servisi: $action", error)
        }
    }

    private fun buildParams(active: Boolean): PictureInPictureParams? {
        if (!isSupported()) return null
        val builder = PictureInPictureParams.Builder().setAspectRatio(Rational(4, 5))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // Ana ekrana dönünce sistem pencereyi kendisi ve kesintisiz açar.
            builder.setAutoEnterEnabled(active)
            builder.setSeamlessResizeEnabled(false)
        }
        return builder.build()
    }

    /** Navigasyon başladı/bitti. */
    @PluginMethod
    fun setActive(call: PluginCall) {
        val active = call.getBoolean("active") ?: return call.reject("active zorunlu")
        val changed = active != navigationActive
        setNavigationState(active)
        if (changed) {
            sendToService(
                if (active) SmartDriveForegroundService.ACTION_NAV_START else SmartDriveForegroundService.ACTION_NAV_STOP,
                call.getString("text"),
                foreground = active,
            )
        }
        activity.runOnUiThread {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) buildParams(active)?.let { activity.setPictureInPictureParams(it) }
            } catch (error: Exception) {
                Log.w(TAG, "Küçük pencere ayarlanamadı", error)
            }
            call.resolve(JSObject().put("pipSupported", isSupported()))
        }
    }

    /** Bildirimdeki kalan yol/varış metni. */
    @PluginMethod
    fun updateText(call: PluginCall) {
        if (navigationActive) sendToService(SmartDriveForegroundService.ACTION_NAV_UPDATE, call.getString("text"), foreground = false)
        call.resolve()
    }

    /** Hemen küçük pencereye geçer. */
    @PluginMethod
    fun enter(call: PluginCall) {
        activity.runOnUiThread { call.resolve(JSObject().put("entered", enterNow())) }
    }

    private fun enterNow(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        return try {
            buildParams(navigationActive)?.let { activity.enterPictureInPictureMode(it) } ?: false
        } catch (error: Exception) {
            Log.w(TAG, "Küçük pencereye geçilemedi", error)
            false
        }
    }

    /** Android 8-11: ana ekrana dönerken etkinlik bunu çağırır (12+ kendiliğinden geçer). */
    fun onUserLeaving() {
        if (navigationActive && Build.VERSION.SDK_INT < Build.VERSION_CODES.S) enterNow()
    }
}
