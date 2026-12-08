package com.aaron.ls100.tv.lan;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.widget.Toast;

public final class UsbMountReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || intent.getAction() == null) return;
        if (Intent.ACTION_MEDIA_MOUNTED.equals(intent.getAction())) {
            String path = intent.getData() != null ? intent.getData().getPath() : "";
            Toast.makeText(context, "100LS TV: 检测到外置 U 盘已挂载 " + path, Toast.LENGTH_LONG).show();
        }
    }
}
