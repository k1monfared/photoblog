package com.k1monfared.photoblog;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;

/**
 * The background job: when changes are still waiting after you leave the app,
 * Android runs this once the phone has a connection. It opens the app's page
 * without a window, lets it publish to GitHub exactly as it would on screen,
 * and tries again later if it couldn't.
 */
public class PublishJob extends JobService {
    private static final int JOB_ID = 4242;
    private static final String PREFS = "photoblog";
    private static final long LIMIT_MS = 8 * 60 * 1000;

    private WebView web;
    private JobParameters params;
    private final Handler main = new Handler(Looper.getMainLooper());

    static void rememberPending(Context ctx, int n) {
        prefs(ctx).edit().putInt("pending", n).apply();
    }

    static void setPending(Context ctx, int n) {
        rememberPending(ctx, n);
        if (n > 0) {
            if (!MainActivity.visible) schedule(ctx);
        } else {
            JobScheduler js = ctx.getSystemService(JobScheduler.class);
            if (js != null) js.cancel(JOB_ID);
        }
    }

    static void scheduleIfPending(Context ctx) {
        if (prefs(ctx).getInt("pending", 0) > 0) schedule(ctx);
    }

    private static void schedule(Context ctx) {
        JobScheduler js = ctx.getSystemService(JobScheduler.class);
        if (js == null) return;
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(ctx, PublishJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                // leave the open app a moment to publish by itself first
                .setMinimumLatency(90 * 1000)
                .setBackoffCriteria(60 * 1000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
                .setPersisted(true)
                .build();
        js.schedule(job);
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    @Override
    public boolean onStartJob(JobParameters p) {
        if (MainActivity.visible || prefs(this).getInt("pending", 0) == 0) return false;
        params = p;
        web = new WebView(this);
        Web.configure(web);
        web.setWebViewClient(new Web.Client(this));
        web.addJavascriptInterface(new Bridge(this, this::finish), "PhotoblogAndroid");
        web.loadUrl(Web.ORIGIN + "/#/background");
        main.postDelayed(() -> finish(1, "took too long"), LIMIT_MS);
        return true;
    }

    private void finish(int left, String problem) {
        if (params == null) return;
        JobParameters p = params;
        params = null;
        main.removeCallbacksAndMessages(null);
        if (web != null) {
            web.removeJavascriptInterface("PhotoblogAndroid");
            web.destroy();
            web = null;
        }
        jobFinished(p, left > 0);
    }

    @Override
    public boolean onStopJob(JobParameters p) {
        params = null;
        main.removeCallbacksAndMessages(null);
        if (web != null) {
            web.destroy();
            web = null;
        }
        return true;
    }
}
