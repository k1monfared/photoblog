package com.k1monfared.photoblog;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.MediaStore;
import android.view.View;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {
    private static final int PICK = 1;
    static volatile boolean visible = false;

    private WebView web;
    private ValueCallback<Uri[]> pickCallback;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        web.setLayoutParams(new android.view.ViewGroup.LayoutParams(-1, -1));
        Web.configure(web);
        web.setWebViewClient(new Web.Client(this));
        web.setWebChromeClient(new Chrome());
        web.addJavascriptInterface(new Bridge(this, null), "PhotoblogAndroid");
        setContentView(web);
        boolean sharedNow = takeShare(getIntent());
        if (state != null) web.restoreState(state);
        if (state == null || web.getUrl() == null) {
            web.loadUrl(Web.ORIGIN + "/" + (sharedNow ? "#/new?shared=1" : ""));
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (takeShare(intent)) {
            web.evaluateJavascript("location.hash='#/';setTimeout(function(){location.hash='#/new?shared=1'},50)", null);
        }
    }

    private boolean takeShare(Intent intent) {
        if (intent == null) return false;
        String action = intent.getAction();
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        ClipData clip = intent.getClipData();
        if (uris.isEmpty() && clip != null && (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action))) {
            for (int i = 0; i < clip.getItemCount(); i++) if (clip.getItemAt(i).getUri() != null) uris.add(clip.getItemAt(i).getUri());
        }
        if (uris.isEmpty()) return false;
        Web.setShared(uris);
        return true;
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    protected void onStart() {
        super.onStart();
        visible = true;
    }

    @Override
    protected void onStop() {
        // The page publishes as soon as it's hidden. If that can't finish (no
        // signal, Android closes the app), the background job takes over.
        visible = false;
        PublishJob.scheduleIfPending(this);
        super.onStop();
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.removeJavascriptInterface("PhotoblogAndroid");
            web.destroy();
        }
        super.onDestroy();
    }

    // ---------- choosing photos ----------

    private class Chrome extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (pickCallback != null) pickCallback.onReceiveValue(null);
            pickCallback = callback;
            boolean many = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
            Intent i;
            if (Build.VERSION.SDK_INT >= 33) {
                // the system photo picker: the camera roll, albums, Google Photos
                i = new Intent(MediaStore.ACTION_PICK_IMAGES);
                if (many) i.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, Math.min(50, MediaStore.getPickImagesMaxLimit()));
            } else {
                i = new Intent(Intent.ACTION_GET_CONTENT);
                i.setType("image/*");
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, many);
            }
            try {
                startActivityForResult(i, PICK);
            } catch (Exception e) {
                pickCallback = null;
                return false;
            }
            return true;
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        if (request != PICK) {
            super.onActivityResult(request, result, data);
            return;
        }
        if (pickCallback == null) return;
        Uri[] uris = null;
        if (result == RESULT_OK && data != null) {
            List<Uri> list = new ArrayList<>();
            ClipData clip = data.getClipData();
            if (clip != null) for (int i = 0; i < clip.getItemCount(); i++) list.add(clip.getItemAt(i).getUri());
            else if (data.getData() != null) list.add(data.getData());
            uris = list.toArray(new Uri[0]);
        }
        pickCallback.onReceiveValue(uris);
        pickCallback = null;
    }
}
