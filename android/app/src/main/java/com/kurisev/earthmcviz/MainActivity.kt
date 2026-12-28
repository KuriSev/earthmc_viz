package com.kurisev.earthmcviz

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat

/**
 * 极简 WebView 壳：页面通过 WebViewAssetLoader 以 https://appassets.androidplatform.net
 * 加载，来源稳定，IndexedDB 可持久保存，升级安装不会清数据。
 */
class MainActivity : Activity() {

    private lateinit var webView: WebView
    private val updater by lazy { AppUpdater(this) }

    override fun onResume() {
        super.onResume()
        updater.resumeInstall()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            settings.apply {
                userAgentString += " EarthMCViz/" + packageManager.getPackageInfo(packageName, 0).versionName
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                allowFileAccess = false
                allowContentAccess = false
            }
            webViewClient = object : WebViewClientCompat() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest
                ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest
                ): Boolean {
                    val url = request.url
                    if (url.scheme == "earthmcviz") {
                        val tag = url.lastPathSegment.orEmpty()
                        if (request.isForMainFrame && request.hasGesture() &&
                            view.url == "https://appassets.androidplatform.net/assets/www/index.html" &&
                            url.host == "update" && tag.matches(Regex("""v\d+\.\d+\.\d+"""))) {
                            updater.download(tag)
                        }
                        return true
                    }
                    if (url.host == "appassets.androidplatform.net") return false
                    // 外部链接（地图 / Wiki）交给系统浏览器
                    startActivity(Intent(Intent.ACTION_VIEW, url))
                    return true
                }
            }
        }

        setContentView(webView)
        webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) webView.goBack()
        else super.onBackPressed()
    }

    override fun onDestroy() {
        if (::webView.isInitialized) webView.destroy()
        super.onDestroy()
    }
}
