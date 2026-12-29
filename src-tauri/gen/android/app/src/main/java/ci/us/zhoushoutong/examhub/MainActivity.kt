package ci.us.zhoushoutong.examhub

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioManager
import android.os.Bundle
import android.os.PowerManager
import android.view.KeyEvent
import android.view.View
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var quizView: WebView? = null
  private var foreground = false
  private var generation = 0
  private var imeVisible = false
  private val power by lazy { getSystemService(PowerManager::class.java) }
  private val powerChanges = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = publishState()
  }

  // 初次导航可能早于 Svelte 挂载。只向页面发送三个状态位，不开放可调用的原生接口。
  private fun publishState() {
    val view = quizView ?: return
    val active = foreground && hasWindowFocus()
    view.evaluateJavascript(
      "window.__examhubAndroid={active:$active,ime:$imeVisible,saver:${power.isPowerSaveMode}};" +
        "window.dispatchEvent(new Event('examhub-android'))", null
    )
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // 旧 WebView 不一定上报导航栏的 CSS 安全区。由宿主一次性处理，避免遮住答题栏或重复留白。
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { root, insets ->
      val area = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
        WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
      root.setPadding(area.left, area.top, area.right, area.bottom)
      val visible = insets.isVisible(WindowInsetsCompat.Type.ime())
      if (imeVisible != visible) {
        imeVisible = visible
        publishState()
      }
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
  }

  // Tauri 的 AppPlugin 已按 WebView 历史处理返回键，不能再注册第二个返回回调。
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    quizView = webView
    publishState()
  }

  override fun onWebViewHistoryChanged(webView: WebView) {
    super.onWebViewHistoryChanged(webView)
    if (webView === quizView) publishState()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (!hasFocus) generation++
    publishState()
  }

  override fun onResume() {
    super.onResume()
    foreground = true
    ContextCompat.registerReceiver(this, powerChanges,
      IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED)
    publishState()
  }

  override fun onPause() {
    foreground = false
    generation++
    unregisterReceiver(powerChanges)
    publishState()
    super.onPause()
  }

  override fun onDestroy() {
    quizView = null
    super.onDestroy()
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val up = when (event.keyCode) {
      KeyEvent.KEYCODE_VOLUME_UP -> true
      KeyEvent.KEYCODE_VOLUME_DOWN -> false
      else -> return super.dispatchKeyEvent(event)
    }
    val view = quizView ?: return super.dispatchKeyEvent(event)
    if (!foreground || !hasWindowFocus() || !view.isAttachedToWindow) return super.dispatchKeyEvent(event)
    // 长按的重复 DOWN 和配对 UP 都不能再次翻题或触发系统音量。
    if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount > 0 || event.isCanceled) return true
    val direction = if (up) "up" else "down"
    val requestGeneration = generation
    view.evaluateJavascript("window.__examhubVolumeKey?.('$direction') === true") { result ->
      // WebView 回调异步返回，切后台或重建后不能再调音量。
      if (result != "true" && foreground && hasWindowFocus() && view.isAttachedToWindow &&
          generation == requestGeneration && quizView === view) {
        val directionFlag = if (up) AudioManager.ADJUST_RAISE else AudioManager.ADJUST_LOWER
        getSystemService(AudioManager::class.java).adjustStreamVolume(
          AudioManager.STREAM_MUSIC, directionFlag, AudioManager.FLAG_SHOW_UI
        )
      }
    }
    return true
  }
}
