package com.sedat.smartdriveai

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.Bundle
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * SmartDriveForegroundService
 * ---------------------------------------------------------------------------
 * Telefon kilitliyken / uygulama arka plandayken JS tarafının (bluetooth-manager.js,
 * gps-tracker.js, sesli asistan) çalışmaya devam edebilmesi için Android'in
 * süreci öldürmesini engelleyen bir "canlı tutma" (keep-alive) servisi.
 *
 * BİLİNÇLİ MİMARİ KARARI: Bu servis Bluetooth'a KENDİSİ DOKUNMAZ. Eğer hem
 * bu native servis hem de JS tarafındaki BluetoothClassicPlugin aynı anda
 * ELM327'ye bağlanmaya çalışırsa iki ayrı soket çakışır ve bağlantı
 * kararsızlaşır. Bu yüzden servisin TEK işi:
 *   1. Android'e "önemli bir iş yapıyorum" sinyali veren kalıcı bir bildirim
 *      göstermek (foreground service şartı),
 *   2. Kısmi bir WakeLock tutarak CPU'nun uyumasını engellemek,
 * - böylece WebView içindeki JS (setInterval'lar, Bluetooth yeniden bağlanma
 * mantığı, GPS izleme) ekran kilitliyken de çalışmaya devam edebilir.
 *
 * İKİ KULLANIM: (1) araç bağlantısını koruma (Ayarlar'dan isteğe bağlı), (2) navigasyon sürerken
 * arka planda konum alma (yalnızca navigasyon boyunca). Biri bitince diğeri sürüyorsa servis kapanmaz.
 *
 * JS tarafı bu servisi core/background-service.js üzerinden başlatıp
 * durdurur ve bildirim metnini (ör. "Bağlandı: ELM327") günceller.
 * ---------------------------------------------------------------------------
 */
class SmartDriveForegroundService : Service() {

    companion object {
        const val CHANNEL_ID = "smart_drive_ai_background"
        const val NOTIFICATION_ID = 1001
        const val ACTION_UPDATE_STATUS = "com.sedat.smartdriveai.UPDATE_STATUS"
        const val ACTION_QUIT = "com.sedat.smartdriveai.QUIT"
        const val ACTION_VEHICLE_STOP = "com.sedat.smartdriveai.VEHICLE_STOP"
        const val ACTION_TRIP_START = "com.sedat.smartdriveai.TRIP_START"
        const val ACTION_TRIP_STOP = "com.sedat.smartdriveai.TRIP_STOP"
        const val ACTION_NAV_START = "com.sedat.smartdriveai.NAV_START"
        const val ACTION_NAV_UPDATE = "com.sedat.smartdriveai.NAV_UPDATE"
        const val ACTION_NAV_STOP = "com.sedat.smartdriveai.NAV_STOP"
        const val ACTION_NAV_END_REQUEST = "com.sedat.smartdriveai.NAV_END_REQUEST"
        const val EXTRA_STATUS_TEXT = "status_text"
        const val VEHICLE_CHANNEL_ID = "smart_drive_ai_vehicle"
        const val VEHICLE_NOTIFICATION_ID = 1002

        /** Yolculuk konumları: WebView arka planda konumu geç alsa ya da alamasa da burada birikir. */
        private val tripFixes = ArrayDeque<DoubleArray>()
        private const val MAX_TRIP_FIXES = 30000

        /** Biriken konumları verir ve siler: [enlem, boylam, doğruluk (m), hız (m/sn, yoksa -1), zaman (ms)]. */
        fun drainTripFixes(): List<DoubleArray> = synchronized(tripFixes) {
            val out = tripFixes.toList()
            tripFixes.clear()
            out
        }

        /** Bildirimdeki "Kapat" düğmesinin PendingIntent'i: uygulamayı tamamen kapatır. */
        fun quitPendingIntent(context: Context): PendingIntent {
            val intent = Intent(context, SmartDriveForegroundService::class.java).apply { action = ACTION_QUIT }
            return PendingIntent.getService(
                context, 1003, intent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
        }

        fun showVehicleConnectedNotification(context: Context, deviceName: String) {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val channel = NotificationChannel(
                    VEHICLE_CHANNEL_ID,
                    "Araç bağlantısı",
                    NotificationManager.IMPORTANCE_DEFAULT,
                ).apply { description = "Araç/OBD bağlantısı bildirimi" }
                manager.createNotificationChannel(channel)
            }
            val openIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
            val pendingIntent = PendingIntent.getActivity(
                context, 1002, openIntent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val notification = NotificationCompat.Builder(context, VEHICLE_CHANNEL_ID)
                .setContentTitle("Smart Drive AI")
                .setContentText("Araç bağlantısı hazır: $deviceName")
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Kapat", quitPendingIntent(context))
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .build()
            manager.notify(VEHICLE_NOTIFICATION_ID, notification)
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var tripListening = false

    private val tripListener = object : LocationListener {
        override fun onLocationChanged(location: Location) {
            synchronized(tripFixes) {
                if (tripFixes.size >= MAX_TRIP_FIXES) tripFixes.removeFirst()
                tripFixes.addLast(doubleArrayOf(
                    location.latitude, location.longitude, location.accuracy.toDouble(),
                    if (location.hasSpeed()) location.speed.toDouble() else -1.0, location.time.toDouble(),
                ))
            }
        }

        // Eski Android sürümleri bu yöntemleri çağırır; tanımlı olmazsa uygulama çöker.
        override fun onProviderEnabled(provider: String) {}
        override fun onProviderDisabled(provider: String) {}
        @Deprecated("Deprecated in Java")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    }

    private fun startTripLocation() {
        if (tripListening) return
        if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) return
        try {
            val manager = getSystemService(Context.LOCATION_SERVICE) as LocationManager
            manager.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000L, 0f, tripListener, Looper.getMainLooper())
            tripListening = true
        } catch (error: Exception) {
            Log.w("SmartDriveService", "Yolculuk konumu başlatılamadı", error)
        }
    }

    private fun stopTripLocation() {
        if (!tripListening) return
        (getSystemService(Context.LOCATION_SERVICE) as LocationManager).removeUpdates(tripListener)
        tripListening = false
    }

    private var vehicleMode = false
    private var navigationMode = false
    /** Yolculuk kaydı: uygulama arka plandayken de konum alınır (kapalıyken yolculuk düz çizgi kalıyordu). */
    private var tripMode = false
    private var vehicleText = "Araç bağlantısı bekleniyor..."
    private var navigationText = "Navigasyon sürüyor"

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_QUIT) {
            quitApp()
            return START_NOT_STICKY
        }

        val text = intent?.getStringExtra(EXTRA_STATUS_TEXT)
        when (intent?.action) {
            ACTION_NAV_END_REQUEST -> NavigationPipPlugin.notifyEndRequested()
            ACTION_UPDATE_STATUS -> { vehicleText = text ?: vehicleText; if (!navigationMode) updateNotification() }
            ACTION_NAV_UPDATE -> { navigationText = text ?: navigationText; if (navigationMode) updateNotification() }
            ACTION_NAV_START -> { navigationMode = true; navigationText = text ?: navigationText; enterForeground() }
            ACTION_NAV_STOP -> { navigationMode = false; continueOrStop() }
            ACTION_TRIP_START -> { tripMode = true; enterForeground(); startTripLocation() }
            ACTION_TRIP_STOP -> { tripMode = false; stopTripLocation(); continueOrStop() }
            ACTION_VEHICLE_STOP -> { vehicleMode = false; continueOrStop() }
            else -> { vehicleMode = true; vehicleText = text ?: vehicleText; enterForeground() }
        }
        // Yalnızca navigasyon içinse, süreç kapatıldıktan sonra servis kendi başına geri gelmesin.
        return if (vehicleMode) START_STICKY else START_NOT_STICKY
    }

    private fun continueOrStop() {
        if (vehicleMode || navigationMode || tripMode) { enterForeground(); return }
        releaseWakeLock()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /** Android 14+ her servis türü için ilgili iznin verilmiş olmasını şart koşar: yalnızca gereken türler bildirilir. */
    private fun enterForeground() {
        var type = 0
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val hasLocation = ContextCompat.checkSelfPermission(this, android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            if ((navigationMode || tripMode) && hasLocation) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            if (vehicleMode || type == 0) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
        }
        if (tryForeground(type)) return
        // Android 14+: konum türü yalnızca uygulama öndeyken eklenebilir. Reddedilirse araç bağlantısı servisi yine de yaşasın.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && type and ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION != 0 &&
            tryForeground(ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        ) return
        stopSelf()
    }

    private fun tryForeground(type: Int): Boolean = try {
        ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type)
        acquireWakeLock()
        true
    } catch (error: Exception) {
        Log.w("SmartDriveService", "Ön plan servisi başlatılamadı (tür $type)", error)
        false
    }

    override fun onBind(intent: Intent?): IBinder? = null

    /**
     * Bildirimdeki "Kapat" düğmesi: bildirimleri kaldırır, servisi durdurur,
     * uygulamayı son uygulamalardan kaldırır ve süreci sonlandırır. Süreç
     * kapanınca Bluetooth soketi ve GPS izleme de OS tarafından bırakılır.
     */
    private fun quitApp() {
        val manager = getSystemService(NotificationManager::class.java)
        manager?.cancel(NOTIFICATION_ID)
        manager?.cancel(VEHICLE_NOTIFICATION_ID)
        releaseWakeLock()
        stopForeground(true)
        stopSelf()
        try {
            getSystemService(ActivityManager::class.java)?.appTasks?.forEach { it.finishAndRemoveTask() }
        } catch (_: Exception) {
            // Görev listesi okunamazsa yalnızca süreç sonlandırılır.
        }
        Handler(Looper.getMainLooper()).postDelayed({ Process.killProcess(Process.myPid()) }, 500)
    }

    override fun onDestroy() {
        stopTripLocation()
        releaseWakeLock()
        super.onDestroy()
    }

    /**
     * Kısmi WakeLock alır - yalnızca CPU'yu uyanık tutar, ekranı AÇMAZ.
     * Pil tüketimini sınırlı tutmak için "acilse" mantığıyla, kullanıcı
     * Ayarlar'dan bu servisi açtığında (opt-in) devrededir.
     */
    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = powerManager.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "SmartDriveAI::BackgroundConnectionLock",
        )
        wakeLock?.acquire(12 * 60 * 60 * 1000L) // Azami 12 saat - sonsuz tutmamak için güvenlik sınırı.
    }

    private fun releaseWakeLock() {
        if (wakeLock?.isHeld == true) {
            wakeLock?.release()
        }
        wakeLock = null
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return

        val channel = NotificationChannel(
            CHANNEL_ID,
            "Smart Drive AI Arka Plan",
            NotificationManager.IMPORTANCE_LOW, // Ses/uyarı olmadan sessiz sekme.
        ).apply {
            description = "Araç bağlantısı arka planda korunurken gösterilir."
        }

        val manager = getSystemService(NotificationManager::class.java)
        manager?.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val openAppIntent = packageManager.getLaunchIntentForPackage(packageName)
        val pendingIntent = PendingIntent.getActivity(
            this, 0, openAppIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(if (navigationMode) "Navigasyon sürüyor" else "Smart Drive AI")
            .setContentText(if (navigationMode) navigationText else if (tripMode) "Yolculuk kaydediliyor" else vehicleText)
            .setOnlyAlertOnce(true)
            .setSmallIcon(R.drawable.ic_stat_notify)
            .setOngoing(true)
            .setContentIntent(pendingIntent)
            .setPriority(NotificationCompat.PRIORITY_LOW)
        if (navigationMode) {
            val endIntent = Intent(this, SmartDriveForegroundService::class.java).apply { action = ACTION_NAV_END_REQUEST }
            builder.addAction(
                android.R.drawable.ic_menu_directions, "Navigasyonu bitir",
                PendingIntent.getService(this, 1004, endIntent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT),
            )
        }
        return builder
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Kapat", quitPendingIntent(this))
            .build()
    }

    private fun updateNotification() {
        val manager = getSystemService(NotificationManager::class.java)
        manager?.notify(NOTIFICATION_ID, buildNotification())
    }
}
