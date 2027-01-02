package com.k1monfared.photoblog;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;

/** What the page can ask of the phone (window.PhotoblogAndroid). */
final class Bridge {
    interface Done { void done(int left, String problem); }

    private final Context ctx;
    private final Done onBackgroundDone;
    private final Handler main = new Handler(Looper.getMainLooper());

    Bridge(Context ctx, Done onBackgroundDone) {
        this.ctx = ctx.getApplicationContext();
        this.onBackgroundDone = onBackgroundDone;
    }

    /** How many changes wait to be published. Keeps the background job in step. */
    @JavascriptInterface
    public void pending(int n) {
        PublishJob.setPending(ctx, n);
    }

    /** Photos shared into the app: [{url, name, type}], once per share. */
    @JavascriptInterface
    public String sharedFiles() {
        return Web.takeShared(ctx);
    }

    /** The background job's page has published what it could. */
    @JavascriptInterface
    public void backgroundDone(int left, String problem) {
        PublishJob.rememberPending(ctx, left);   // the job reschedules itself if anything is left
        if (onBackgroundDone != null) main.post(() -> onBackgroundDone.done(left, problem));
    }

    @JavascriptInterface
    public String version() {
        return BuildConfigVersion.NAME;
    }
}
