package com.k1monfared.photoblog;

import android.annotation.SuppressLint;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * The app's screens are app/web, bundled in the APK and served from a fixed
 * https address that only exists inside the app. Same address every time, so
 * the phone's queue and saved posts (IndexedDB) stay put across updates.
 */
final class Web {
    static final String HOST = "photoblog.app";
    static final String ORIGIN = "https://" + HOST;

    private static final Map<String, String> TYPES = new HashMap<>();
    static {
        TYPES.put("html", "text/html");
        TYPES.put("js", "text/javascript");
        TYPES.put("css", "text/css");
        TYPES.put("png", "image/png");
        TYPES.put("svg", "image/svg+xml");
        TYPES.put("json", "application/json");
        TYPES.put("webmanifest", "application/manifest+json");
    }

    /** Photos shared into the app, waiting for the page to pick them up. */
    static final List<Uri> shared = new ArrayList<>();
    private static boolean sharedTaken = true;

    private Web() {}

    @SuppressLint("SetJavaScriptEnabled")
    static void configure(WebView view) {
        WebSettings s = view.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setSupportMultipleWindows(false);   // target=_blank links come to shouldOverrideUrlLoading
        s.setMediaPlaybackRequiresUserGesture(true);
    }

    static WebResourceResponse serve(Context ctx, WebResourceRequest req) {
        Uri uri = req.getUrl();
        if (!HOST.equals(uri.getHost())) return null;   // everything else (GitHub) goes to the network
        String path = uri.getPath() == null ? "/" : uri.getPath();
        try {
            if (path.startsWith("/__shared/")) return sharedFile(ctx, path);
            String asset = path.equals("/") ? "index.html" : path.substring(1);
            if (asset.contains("..")) return notFound();
            InputStream in;
            try {
                in = ctx.getAssets().open(asset);
            } catch (IOException e) {
                if (asset.contains(".")) return notFound();
                asset = "index.html";
                in = ctx.getAssets().open(asset);
            }
            String ext = asset.substring(asset.lastIndexOf('.') + 1);
            String type = TYPES.containsKey(ext) ? TYPES.get(ext) : "application/octet-stream";
            WebResourceResponse r = new WebResourceResponse(type, type.startsWith("text/") ? "utf-8" : null, in);
            Map<String, String> h = new HashMap<>();
            h.put("Cache-Control", "no-cache");
            r.setResponseHeaders(h);
            return r;
        } catch (IOException e) {
            return notFound();
        }
    }

    private static WebResourceResponse sharedFile(Context ctx, String path) throws IOException {
        int i;
        try {
            i = Integer.parseInt(path.substring("/__shared/".length()));
        } catch (NumberFormatException e) {
            return notFound();
        }
        Uri u;
        synchronized (shared) {
            if (i < 0 || i >= shared.size()) return notFound();
            u = shared.get(i);
        }
        ContentResolver cr = ctx.getContentResolver();
        String type = cr.getType(u);
        InputStream in = cr.openInputStream(u);
        if (in == null) return notFound();
        return new WebResourceResponse(type == null ? "image/jpeg" : type, null, in);
    }

    private static WebResourceResponse notFound() {
        WebResourceResponse r = new WebResourceResponse("text/plain", "utf-8", new java.io.ByteArrayInputStream(new byte[0]));
        r.setStatusCodeAndReasonPhrase(404, "Not Found");
        return r;
    }

    /** The list of shared photos, as the page asks for it, then forgotten. */
    static String takeShared(Context ctx) {
        JSONArray out = new JSONArray();
        synchronized (shared) {
            if (sharedTaken) return "[]";
            sharedTaken = true;   // the files stay readable; the list is handed over once
            for (int i = 0; i < shared.size(); i++) {
                Uri u = shared.get(i);
                try {
                    JSONObject o = new JSONObject();
                    o.put("url", ORIGIN + "/__shared/" + i);
                    o.put("name", displayName(ctx, u));
                    String t = ctx.getContentResolver().getType(u);
                    o.put("type", t == null ? "image/jpeg" : t);
                    out.put(o);
                } catch (Exception ignored) {
                    // skip it
                }
            }
        }
        return out.toString();
    }

    static void setShared(List<Uri> uris) {
        synchronized (shared) {
            shared.clear();
            shared.addAll(uris);
            sharedTaken = false;
        }
    }

    private static String displayName(Context ctx, Uri u) {
        try (Cursor c = ctx.getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null) return n;
            }
        } catch (Exception ignored) {
            // fall through
        }
        String last = u.getLastPathSegment();
        return last == null ? "photo.jpg" : last;
    }

    /** Links to other sites (the live blog, GitHub) open in the browser. */
    static class Client extends WebViewClient {
        private final Context ctx;

        Client(Context ctx) { this.ctx = ctx; }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            return serve(ctx, request);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri u = request.getUrl();
            if (HOST.equals(u.getHost())) return false;
            String scheme = u.getScheme();
            if ("http".equals(scheme) || "https".equals(scheme)) {
                try {
                    Intent i = new Intent(Intent.ACTION_VIEW, u);
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    ctx.startActivity(i);
                } catch (Exception ignored) {
                    // no browser
                }
            }
            return true;
        }
    }
}
