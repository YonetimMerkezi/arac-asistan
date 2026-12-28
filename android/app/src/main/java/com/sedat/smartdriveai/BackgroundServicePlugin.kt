package com.sedat.smartdriveai

import android.content.Intent
import android.os.Build
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

/**
 * BackgroundServicePlugin
 * ---------------------------------------------------------------------------
 * SmartDriveForegroundService'i JS tarafından (core/background-service.js)
 * başlatmak/durdurmak/bildirim metnini güncellemek için ince Capacitor köprüsü.
 * ---------------------------------------------------------------------------
 */
@CapacitorPlugin(
    name = "BackgroundService",
    permissions = [
        Permission(strings = [android.Manifest.permission.POST_NOTIFICATIONS], alias = "notifications"),
    ],
)
class BackgroundServicePlugin : Plugin() {

    @PluginMethod
    fun start(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            && getPermissionState("notifications") != com.getcapacitor.PermissionState.GRANTED
        ) {
            requestPermissionForAlias("notifications", call, "startCallback")
            return
        }
        startServiceInternal(call)
    }

    @PermissionCallback
    private fun startCallback(call: PluginCall) {
        // Bildirim izni reddedilse bile servis başlatılabilir (Android 12 ve altı
        // için izin gerekmez, üstünde bildirim görünmeyebilir ama servis çalışır).
        startServiceInternal(call)
    }

    private fun startServiceInternal(call: PluginCall) {
        val statusText = call.getString("statusText") ?: "Araç bağlantısı bekleniyor..."
        val intent = Intent(context, SmartDriveForegroundService::class.java).apply {
            putExtra(SmartDriveForegroundService.EXTRA_STATUS_TEXT, statusText)
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent)
        } else {
            context.startService(intent)
        }

        val result = JSObject()
        result.put("started", true)
        call.resolve(result)
    }

    @PluginMethod
    fun updateStatus(call: PluginCall) {
        val statusText = call.getString("statusText") ?: return call.reject("statusText zorunlu")
        val intent = Intent(context, SmartDriveForegroundService::class.java).apply {
            action = SmartDriveForegroundService.ACTION_UPDATE_STATUS
            putExtra(SmartDriveForegroundService.EXTRA_STATUS_TEXT, statusText)
        }
        // Servis zaten çalışıyor: yalnızca metin güncellenir. startForegroundService arka planda Android 12+'da reddedilir
        // ve servise 5 sn içinde startForeground çağırma zorunluluğu getirirdi (çağrılmazsa uygulama kapatılır).
        try { context.startService(intent) } catch (e: Exception) { android.util.Log.w("BackgroundService", "Durum metni güncellenemedi", e) }
        call.resolve()
    }


    @PluginMethod
    fun notifyVehicleConnected(call: PluginCall) {
        val deviceName = call.getString("deviceName") ?: "OBD cihazı"
        SmartDriveForegroundService.showVehicleConnectedNotification(context, deviceName)
        call.resolve()
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        // Navigasyon sürüyorsa servis onun için çalışmaya devam eder.
        val intent = Intent(context, SmartDriveForegroundService::class.java).apply { action = SmartDriveForegroundService.ACTION_VEHICLE_STOP }
        try { context.startService(intent) } catch (_: Exception) { context.stopService(intent) }
        call.resolve()
    }

    /**
     * Telefon açılışında "Bağlanmak için dokun" bildiriminin gösterilip
     * gösterilmeyeceğini ayarlar (bkz. BootReceiver.kt, BootPreference.kt).
     * Varsayılan KAPALI - kullanıcı Ayarlar'dan açıkça açmalı.
     */
    @PluginMethod
    fun setAutoStartOnBoot(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: return call.reject("enabled zorunlu")
        BootPreference.setAutoStartEnabled(context, enabled)
        call.resolve()
    }

    @PluginMethod
    fun isAutoStartOnBoot(call: PluginCall) {
        val result = JSObject()
        result.put("enabled", BootPreference.isAutoStartEnabled(context))
        call.resolve(result)
    }

    /**
     * Yolculuk kaydı başladı/bitti: sürerken konum eklentisi arka planda GPS'i kapatmaz (scripts/patch-geolocation.js)
     * ve ön plan servisi konum türüyle çalışır.
     */
    @PluginMethod
    fun setTripTracking(call: PluginCall) {
        setTripState(call.getBoolean("active") ?: false)
        call.resolve()
    }

    @PluginMethod
    fun drainTripFixes(call: PluginCall) {
        val fixes = JSArray()
        SmartDriveForegroundService.drainTripFixes().forEach { fix ->
            val row = JSArray()
            fix.forEach { row.put(it) }
            fixes.put(row)
        }
        val result = JSObject()
        result.put("fixes", fixes)
        call.resolve(result)
    }

    private fun setTripState(active: Boolean) {
        System.setProperty("sda.tripActive", if (active) "1" else "0")
        val intent = Intent(context, SmartDriveForegroundService::class.java).apply {
            action = if (active) SmartDriveForegroundService.ACTION_TRIP_START else SmartDriveForegroundService.ACTION_TRIP_STOP
        }
        try {
            if (active) androidx.core.content.ContextCompat.startForegroundService(context, intent) else context.startService(intent)
        } catch (e: Exception) {
            android.util.Log.w("BackgroundService", "Yolculuk servisi değiştirilemedi", e)
        }
    }

    override fun handleOnDestroy() {
        if (System.getProperty("sda.tripActive") == "1") setTripState(false)
        super.handleOnDestroy()
    }
}
