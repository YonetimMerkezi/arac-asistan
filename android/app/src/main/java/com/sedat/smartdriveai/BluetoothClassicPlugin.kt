package com.sedat.smartdriveai

import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothSocket
import android.util.Log
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.PermissionState
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * BluetoothClassicPlugin
 * ---------------------------------------------------------------------------
 * Bluetooth Classic (SPP - Serial Port Profile) uzerinden ELM327 OBD2
 * adaptorleriyle haberlesme saglayan ozel Capacitor eklentisi.
 *
 * Neden gerekli: Piyasadaki ucuz ELM327 adaptorlerinin buyuk cogunlugu
 * BLE degil, klasik Bluetooth SPP kullanir. Capacitor'un resmi/topluluk
 * eklentileri (@capacitor-community/bluetooth-le) yalnizca BLE'yi
 * destekler, bu yuzden BluetoothSocket tabanli bu native kopru yazildi.
 *
 * JS tarafi: src/bluetooth/native-bridge.js bu eklentiyi
 * Capacitor.registerPlugin('BluetoothClassic') ile cagirir.
 *
 * Tek sorumluluk: yalnizca ham byte okuma/yazma ve baglanti yasam dongusu.
 * ELM327 komut mantigi, PID ayristirma vb. JS tarafinda (obd/elm327.js)
 * yapilir - native taraf "aptal boru" (dumb pipe) olarak kalir.
 * ---------------------------------------------------------------------------
 */
@CapacitorPlugin(
    name = "BluetoothClassic",
    permissions = [
        Permission(strings = [android.Manifest.permission.BLUETOOTH_CONNECT], alias = "bluetooth"),
        Permission(strings = [android.Manifest.permission.BLUETOOTH_SCAN], alias = "bluetoothScan")
    ]
)
class BluetoothClassicPlugin : Plugin() {

    companion object {
        private const val TAG = "BluetoothClassicPlugin"

        /** Tek soket stratejisi icin azami connect() suresi (ms): 3 strateji x 12 sn < JS zaman asimi. */
        private const val STRATEGY_TIMEOUT_MS = 12000L

        /** Standart Seri Port Profili (SPP) UUID'si - tum ELM327 klonlarinda ortaktir. */
        private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")
    }

    private var socket: BluetoothSocket? = null
    private var inputStream: InputStream? = null
    private var outputStream: OutputStream? = null
    private val executor: ExecutorService = Executors.newSingleThreadExecutor()

    /**
     * Okuma dongusu icin AYRI, ozel bir thread (executor'dan BAGIMSIZ).
     *
     * KRITIK HATA (bulundu ve duzeltildi): Onceki surumde startReadLoop()
     * sonsuz dongusunu de write()/connect() ile AYNI tek-thread'li
     * `executor`'a gonderiyordu. `stream.read()` cagrisi BLOKE EDICI
     * oldugu icin, okuma dongusu baslar baslamaz o TEK thread'i SONSUZA
     * KADAR isgal ediyordu - bu yuzden write()'in kendi `executor.execute`
     * gorevi kuyrukta SONSUZA KADAR bekleyip HICBIR ZAMAN calismiyordu.
     * Sonuc: ELM327'ye gonderilen HER komut (ATZ dahil) gercekte ADAPTORE
     * HIC ULASMIYORDU - JS tarafindaki "yanit vermedi" hatalari aslinda
     * adaptorun sessiz kalmasi degil, verinin native katmanda hic
     * gonderilmemis olmasiydi. Cozum: okuma donguse KENDI thread'ini
     * verip `executor`'u yalniz kisa omurlu gorevler (write/connect/
     * disconnect) icin serbest birakmak.
     */
    private var readThread: Thread? = null

    @Volatile
    private var readLoopActive = false

    /**
     * Her yeni baglantida artar. Eski baglantinin okuma thread'i / yazma hatasi,
     * YENI kurulmus baglantiyi yanlislikla kapatmasin diye her kopma bildirimi
     * kendi baglanti numarasini tasir; numara guncel degilse yok sayilir.
     */
    @Volatile
    private var connectionId = 0L

    /** Yarim kalmis (henuz baglanmamis) soket: iptal edilince bloke connect() hemen kopsun. */
    @Volatile
    private var connectingSocket: BluetoothSocket? = null

    /** Her disconnect()'te artar; ondan once istenmis bekleyen connect girisimleri iptal sayilir. */
    @Volatile
    private var cancelGen = 0L

    /** Su an bagli olan cihazin adresi (ayni cihaza tekrar connect gelirse saglam baglanti bozulmasin). */
    @Volatile
    private var connectedAddress: String? = null

    /** Ayni anda tek baglanma girisimi: ust uste gelen connect() cagrilari birbirini bozmasin. */
    private val connectLock = Any()

    /**
     * Eslestirilmis (paired) cihazlari dondurur. Kullanici once Android
     * sistem ayarlarindan ELM327 adaptorunu eslestirmis olmalidir.
     */
    @PluginMethod
    fun listPairedDevices(call: PluginCall) {
        if (getPermissionState("bluetooth") != PermissionState.GRANTED) {
            requestPermissionForAlias("bluetooth", call, "listPairedDevicesCallback")
            return
        }
        resolvePairedDevices(call)
    }

    @PermissionCallback
    private fun listPairedDevicesCallback(call: PluginCall) {
        if (getPermissionState("bluetooth") == PermissionState.GRANTED) {
            resolvePairedDevices(call)
        } else {
            call.reject("BLUETOOTH_CONNECT izni verilmedi")
        }
    }

    private fun resolvePairedDevices(call: PluginCall) {
        val adapter = BluetoothAdapter.getDefaultAdapter()
        if (adapter == null) {
            call.reject("Bu cihazda Bluetooth donanimi bulunamadi")
            return
        }
        if (!adapter.isEnabled) {
            call.reject("BLUETOOTH_DISABLED")
            return
        }

        try {
            val devices = JSArray()
            for (device: BluetoothDevice in adapter.bondedDevices) {
                val entry = JSObject()
                entry.put("name", device.name)
                entry.put("address", device.address)
                devices.put(entry)
            }
            val result = JSObject()
            result.put("devices", devices)
            call.resolve(result)
        } catch (e: SecurityException) {
            call.reject("Bluetooth izni eksik", e)
        }
    }

    /**
     * Verilen MAC adresine SPP uzerinden baglanir (en fazla 3 deneme). Baglanti
     * kurulduktan sonra okuma dongusu baslar ve gelen veri "read" event'i olarak
     * JS tarafina iletilir.
     *
     * UCUZ ELM327 KLONLARI NOTU: Standart UUID tabanli SPP soketi bircok ucuz
     * klonda SDP kaydi duzgun yayinlanmadigi icin basarisiz olur; bu durumda
     * "kanal 1" soketine (yansima ile) dusulur. Ilk deneme sik sik basarisiz
     * oldugundan kisa beklemelerle yeniden denenir.
     */
    @PluginMethod
    fun connect(call: PluginCall) {
        val address = call.getString("address")
        if (address.isNullOrEmpty()) {
            call.reject("address parametresi zorunlu")
            return
        }
        // Android 12+: izin yoksa once iste, sonra baglan (otomatik baglanma da izinsiz kalmasin).
        if (getPermissionState("bluetooth") != PermissionState.GRANTED) {
            requestPermissionForAlias("bluetooth", call, "connectPermissionCallback")
            return
        }
        doConnect(call, address)
    }

    @PermissionCallback
    private fun connectPermissionCallback(call: PluginCall) {
        val address = call.getString("address")
        if (getPermissionState("bluetooth") == PermissionState.GRANTED && !address.isNullOrEmpty()) {
            doConnect(call, address)
        } else {
            call.reject("BLUETOOTH_CONNECT izni verilmedi")
        }
    }

    private fun doConnect(call: PluginCall, address: String) {
        val requestGen = cancelGen
        executor.execute {
            synchronized(connectLock) {
                try {
                    if (cancelGen != requestGen) throw IOException("Baglanma iptal edildi")
                    // Ayni cihaza zaten saglam bagliysak dokunma: yeniden baglanma, calisan hatti kapatip
                    // arada "Aktif baglanti yok" hatasina yol aciyordu.
                    val existing = socket
                    if (existing != null && existing.isConnected && connectedAddress == address &&
                        outputStream != null && readLoopActive) {
                        val ok = JSObject()
                        ok.put("connected", true)
                        ok.put("address", address)
                        call.resolve(ok)
                        return@synchronized
                    }
                    // Onceki (yarim kalmis ya da eski) baglantiyi temiz kapat.
                    readLoopActive = false
                    closeQuietly()

                    val adapter = BluetoothAdapter.getDefaultAdapter()
                        ?: throw IOException("Bluetooth donanimi yok")
                    if (!adapter.isEnabled) throw IOException("BLUETOOTH_DISABLED")
                    val device = adapter.getRemoteDevice(address)

                    // Kesif acikken baglanti yavaslar - izin yoksa sessizce atla (zorunlu degil).
                    try {
                        if (adapter.isDiscovering) adapter.cancelDiscovery()
                    } catch (permissionError: SecurityException) {
                        Log.w(TAG, "BLUETOOTH_SCAN izni yok, kesif kontrolu atlaniyor", permissionError)
                    }

                    // JS katmani zaten artan beklemeyle yeniden dener; burada tek tur (3 strateji) yeterli.
                    val newSocket = openSocketWithFallback(device) { cancelGen != requestGen }
                    val connected = newSocket
                    if (cancelGen != requestGen) {
                        try { connected.close() } catch (ignored: IOException) {}
                        throw IOException("Baglanma iptal edildi")
                    }

                    val id = ++connectionId
                    socket = connected
                    connectedAddress = address
                    inputStream = connected.inputStream
                    outputStream = connected.outputStream
                    startReadLoop(id, connected, connected.inputStream)

                    val result = JSObject()
                    result.put("connected", true)
                    result.put("address", address)
                    call.resolve(result)
                    notifyConnectionChangeOnMainThread(true, address)
                } catch (e: Exception) {
                    Log.e(TAG, "Baglanti hatasi: $address", e)
                    closeQuietly()
                    call.reject("Baglanti kurulamadi: ${e.message}", e)
                    notifyConnectionChangeOnMainThread(false, address)
                }
            }
        }
    }

    /**
     * Soket stratejilerini sirayla dener: (1) standart SPP, (2) guvensiz (insecure) SPP - bircok ELM327
     * klonu guvenli RFCOMM'u reddeder, (3) yansima ile "kanal 1". Basarisiz soket her durumda kapatilir;
     * ilk hata (en bilgilendirici olan) sonunda firlatilir. Baglanma iptal edilmisse siradakine gecilmez.
     */
    private val watchdogHandler = android.os.Handler(android.os.Looper.getMainLooper())

    private fun openSocketWithFallback(device: BluetoothDevice, isCancelled: () -> Boolean): BluetoothSocket {
        val strategies: List<Pair<String, () -> BluetoothSocket>> = listOf(
            "SPP" to { device.createRfcommSocketToServiceRecord(SPP_UUID) },
            "SPP-insecure" to { device.createInsecureRfcommSocketToServiceRecord(SPP_UUID) },
            "kanal-1" to {
                device.javaClass
                    .getMethod("createRfcommSocket", Int::class.javaPrimitiveType)
                    .invoke(device, 1) as BluetoothSocket
            },
        )
        val errors = mutableListOf<String>()
        for ((name, create) in strategies) {
            if (isCancelled()) throw IOException("Baglanma iptal edildi")
            var candidate: BluetoothSocket? = null
            try {
                candidate = create()
                connectingSocket = candidate
                // Ulasilamayan adaptorde connect() ~12-30 sn bloke kalabilir; JS zaman asimindan (50 sn)
                // once hatayi gorebilmek icin her stratejiye sert sure siniri koy.
                val guarded = candidate
                val watchdog = Runnable { try { guarded.close() } catch (ignored: IOException) {} }
                watchdogHandler.postDelayed(watchdog, STRATEGY_TIMEOUT_MS)
                try {
                    candidate.connect()
                } finally {
                    watchdogHandler.removeCallbacks(watchdog)
                }
                connectingSocket = null
                Log.i(TAG, "Soket baglandi: $name")
                return candidate
            } catch (e: Exception) {
                connectingSocket = null
                try { candidate?.close() } catch (ignored: IOException) {}
                Log.w(TAG, "Soket stratejisi basarisiz: $name", e)
                errors.add("$name: ${e.message}")
            }
        }
        throw IOException(errors.joinToString(" | ").ifEmpty { "Baglanti kurulamadi" })
    }

    /**
     * notifyListeners() ana (UI) thread'inde cagrilmalidir - arka plandan dogrudan
     * cagirmak bazi cihazlarda yakalanamayan istisnayla uygulamayi cokertebilir.
     */
    private fun notifyConnectionChangeOnMainThread(connected: Boolean, address: String?) {
        val payload = connectionState(connected, address)
        activity?.runOnUiThread {
            try {
                notifyListeners("connectionChange", payload)
            } catch (e: Exception) {
                Log.e(TAG, "connectionChange bildirimi gonderilemedi", e)
            }
        } ?: notifyListeners("connectionChange", payload)
    }

    /**
     * ELM327'ye ham komut gonderir (or. "ATZ\r"). Komut mantigi JS tarafindadir.
     * Yazma, baglanti numarasi ile korunur: arada baglanti yenilendiyse eski akisa yazilmaz.
     */
    @PluginMethod
    fun write(call: PluginCall) {
        val data = call.getString("data")
        if (data == null) {
            call.reject("data parametresi zorunlu")
            return
        }
        val stream = outputStream
        val id = connectionId
        if (stream == null) {
            call.reject("Aktif baglanti yok")
            return
        }

        executor.execute {
            try {
                stream.write(data.toByteArray())
                stream.flush()
                call.resolve()
            } catch (e: IOException) {
                Log.e(TAG, "Yazma hatasi", e)
                call.reject("Veri gonderilemedi: ${e.message}", e)
                handleUnexpectedDisconnect(id)
            }
        }
    }

    /** Baglantiyi kullanici istegiyle kapatir ve kaynaklari serbest birakir. */
    @PluginMethod
    fun disconnect(call: PluginCall) {
        cancelGen++ // bekleyen/yarim kalmis connect girisimlerini iptal et
        try { connectingSocket?.close() } catch (ignored: IOException) {}
        connectionId++ // bekleyen eski okuma/yazma hata bildirimlerini gecersiz kil
        readLoopActive = false
        closeQuietly()
        call.resolve()
        notifyConnectionChangeOnMainThread(false, null)
    }

    /**
     * Soketten surekli okuyan arka plan dongusu. Gelen baytlar ELM327 istemi (">") gorulene kadar
     * biriktirilir ve TAMAMLANMIS yanit(lar) tek "read" event'i olarak JS'e gider: adaptor bir yaniti
     * 3-6 parca halinde yolluyordu, her parca ayri bir JS koprusu cagrisiydi ve surus sirasinda veri
     * akisini kesik kesik yapiyordu. ">" hic gelmezse (bozuk akis) 4 KB'ta bir yine iletilir.
     * Yanit ayristirmasi JS'te (obd/elm327.js) yapilir.
     * Dongu kendi baglanti numarasini bilir: baglanti yenilenirse sessizce sonlanir.
     */
    private fun startReadLoop(id: Long, sock: BluetoothSocket, stream: InputStream) {
        readLoopActive = true
        val thread = Thread {
            val buffer = ByteArray(1024)
            val pending = StringBuilder()
            while (readLoopActive && id == connectionId) {
                try {
                    val bytesRead = stream.read(buffer)
                    if (bytesRead == -1) throw IOException("Akis kapandi (bytesRead == -1)")
                    if (id != connectionId) break
                    pending.append(String(buffer, 0, bytesRead))
                    val promptAt = pending.lastIndexOf(">")
                    val chunk: String
                    if (promptAt >= 0) {
                        chunk = pending.substring(0, promptAt + 1)
                        pending.delete(0, promptAt + 1)
                    } else if (pending.length >= 4096) {
                        chunk = pending.toString()
                        pending.setLength(0)
                    } else {
                        continue
                    }
                    val payload = JSObject()
                    payload.put("data", chunk)
                    activity?.runOnUiThread {
                        try {
                            notifyListeners("read", payload)
                        } catch (e: Exception) {
                            Log.e(TAG, "read bildirimi gonderilemedi", e)
                        }
                    } ?: notifyListeners("read", payload)
                } catch (e: IOException) {
                    if (readLoopActive && id == connectionId) {
                        Log.w(TAG, "Okuma dongusunde baglanti koptu", e)
                        handleUnexpectedDisconnect(id)
                    }
                    break
                }
            }
        }
        thread.name = "BluetoothClassicReadLoop"
        readThread = thread
        thread.start()
    }

    /**
     * Beklenmedik kopma: yalnizca GUNCEL baglanti icin ve yalnizca bir kez islenir.
     * JS (bluetooth-manager.js) "connectionChange" ile otomatik yeniden baglanmayi baslatir.
     */
    private fun handleUnexpectedDisconnect(id: Long) {
        synchronized(connectLock) {
            if (id != connectionId) return
            connectionId++
            readLoopActive = false
            closeQuietly()
        }
        notifyConnectionChangeOnMainThread(false, null)
    }

    private fun connectionState(connected: Boolean, address: String?): JSObject {
        val state = JSObject()
        state.put("connected", connected)
        if (address != null) state.put("address", address)
        return state
    }

    /** Tum akis/soket kaynaklarini guvenle kapatir; referanslar her durumda null'a cekilir. */
    private fun closeQuietly() {
        try { inputStream?.close() } catch (ignored: IOException) {}
        try { outputStream?.close() } catch (ignored: IOException) {}
        try { socket?.close() } catch (ignored: IOException) {}
        inputStream = null
        outputStream = null
        socket = null
        connectedAddress = null
    }

    override fun handleOnDestroy() {
        connectionId++
        readLoopActive = false
        closeQuietly()
        executor.shutdownNow()
        super.handleOnDestroy()
    }
}
