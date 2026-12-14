package com.sailingharvestmoon.harvestwatch;

import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/** The app's one screen: how to add the widget, and buttons to add it, refresh it, or open Harvest Watch. */
public class MainActivity extends Activity {
    private FrameLayout preview;
    private TextView status;
    private int previewW, previewH, previewPage;    // dp, and which page

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        float dp = getResources().getDisplayMetrics().density;
        int pad = Math.round(20 * dp);

        // A preview of the widget, with the latest forecast
        preview = new FrameLayout(this);
        int screenW = getResources().getConfiguration().screenWidthDp;
        previewW = getIntent().getIntExtra("w", Math.min(380, screenW - 40));
        previewH = getIntent().getIntExtra("h", 500);
        previewPage = getIntent().getIntExtra("page", 0);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(Math.round(previewW * dp), Math.round(previewH * dp));
        lp.gravity = Gravity.CENTER_HORIZONTAL;
        lp.topMargin = pad;
        lp.bottomMargin = pad;
        preview.setLayoutParams(lp);
        showPreview();
        status = new TextView(this);
        status.setTextSize(13);
        status.setText(Store.status(this));
        new Thread(() -> {
            Store.fetchAll(this, true);
            ForecastWidget.drawAll(this);
            runOnUiThread(() -> {
                showPreview();
                status.setText(Store.status(this));
            });
        }).start();

        if (getIntent().hasExtra("h")) {      // only the preview, at the size asked (for screenshots)
            LinearLayout only = new LinearLayout(this);
            only.setOrientation(LinearLayout.VERTICAL);
            only.setPadding(pad, pad * 2, pad, pad);
            only.addView(preview);
            setContentView(only);
            return;
        }

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setPadding(pad, pad * 2, pad, pad);

        TextView title = new TextView(this);
        title.setText("Harvest Watch forecast widget");
        title.setTextSize(22);
        col.addView(title);
        col.addView(preview);

        TextView how = new TextView(this);
        how.setTextSize(16);
        how.setPadding(0, 0, 0, pad);
        LinearLayout pages = new LinearLayout(this);
        pages.setGravity(Gravity.CENTER);
        String[] names = {"Now", "Days", "Sea"};
        for (int i = 0; i < 3; i++) {
            final int pg = i;
            Button b = new Button(this);
            b.setText("Show " + names[i]);
            b.setOnClickListener(x -> { previewPage = pg; showPreview(); });
            pages.addView(b);
        }
        col.addView(pages);
        col.addView(status);

        how.setText("To add it: touch and hold an empty spot on the home screen → Widgets → "
                + "Harvest Watch → drag \"Harvest Watch forecast\" onto the screen.\n\n"
                + "Make it about full height (touch and hold it, then drag its edges). The tabs at its bottom "
                + "switch between Now, Days (the Bahamas Met forecast, \u2605 where the models disagree) "
                + "and Sea (marine forecasts, tides, sun and moon).\n\n"
                + "It refreshes about every 30 minutes; tap ↻ on it to refresh now. Tap any part to "
                + "open that page of Harvest Watch.");
        col.addView(how);

        if (Build.VERSION.SDK_INT >= 26) {
            AppWidgetManager m = getSystemService(AppWidgetManager.class);
            if (m != null && m.isRequestPinAppWidgetSupported()) {
                Button add = new Button(this);
                add.setText("Add the widget to the home screen");
                add.setOnClickListener(x -> m.requestPinAppWidget(new ComponentName(this, ForecastWidget.class), null, null));
                col.addView(add);
            }
        }

        Button refresh = new Button(this);
        refresh.setText("Refresh the widget now");
        refresh.setOnClickListener(x -> {
            sendBroadcast(new Intent(this, ForecastWidget.class).setAction(ForecastWidget.ACTION_REFRESH));
            Toast.makeText(this, "Refreshing…", Toast.LENGTH_SHORT).show();
            status.postDelayed(() -> status.setText(Store.status(this)), 8000);
        });
        col.addView(refresh);

        Button open = new Button(this);
        open.setText("Open Harvest Watch");
        open.setOnClickListener(x -> startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(Store.APP_URL + "#weather"))));
        col.addView(open);

        TextView ver = new TextView(this);
        ver.setGravity(Gravity.CENTER);
        ver.setPadding(0, pad, 0, 0);
        try {
            ver.setText("Version " + getPackageManager().getPackageInfo(getPackageName(), 0).versionName);
        } catch (Exception ignored) {
        }
        col.addView(ver);

        ScrollView sv = new ScrollView(this);
        sv.addView(col);
        setContentView(sv);
    }

    private void showPreview() {
        try {
            View v = ForecastWidget.build(this, 0, previewW, previewPage).apply(this, preview);
            preview.removeAllViews();
            preview.addView(v);
        } catch (Exception ignored) {
        }
    }
}
