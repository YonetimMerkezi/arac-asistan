package com.sedat.smartdriveai

import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.getcapacitor.BridgeActivity

/**
 * MainActivity
 * ---------------------------------------------------------------------------
 * Capacitor'un ana Activity'si. Özel yazdığımız eklentileri köprüye
 * (bridge) kaydeder - aksi halde JS tarafındaki Capacitor.registerPlugin(...)
 * çağrıları native karşılıklarını bulamaz.
 *
 * NOT: Bu dosya `npx cap add android` ile tam Android proje iskeleti
 * oluşturulduğunda otomatik üretilen MainActivity.kt'nin YERİNE
 * kullanılmalıdır (registerPlugin satırları eklenmiş hali).
 * ---------------------------------------------------------------------------
 */
class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(BluetoothClassicPlugin::class.java)
        registerPlugin(BackgroundServicePlugin::class.java)
        registerPlugin(AppLauncherPlugin::class.java)
        registerPlugin(AppUpdatePlugin::class.java)
        registerPlugin(NavigationPipPlugin::class.java)
        super.onCreate(savedInstanceState)
        applyImmersiveMode()
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        (bridge?.getPlugin("NavigationPip")?.instance as? NavigationPipPlugin)?.onUserLeaving()
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        NavigationPipPlugin.notifyPipChange(isInPictureInPictureMode)
        if (!isInPictureInPictureMode) applyImmersiveMode()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        // Başka bir pencereden (bildirim paneli, klavye) dönünce çubuklar geri gelmesin.
        if (hasFocus) applyImmersiveMode()
    }

    /**
     * Tam ekran: durum çubuğu ve gezinme çubuğu gizlenir, içerik çentik/kamera
     * alanının altına da uzanır. Kenardan kaydırınca çubuklar geçici görünür.
     */
    private fun applyImmersiveMode() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val attrs = window.attributes
            attrs.layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
            } else {
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
            window.attributes = attrs
        }
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }
}
