package app.pdfvance;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

import com.google.androidbrowserhelper.trusted.LauncherActivity;

/** Öffnet PDFVance in Chrome. Geteilte PDFs werden wie geöffnete behandelt und bleiben so auf dem Gerät. */
public class StartActivity extends LauncherActivity {
    @Override
    protected void onCreate(Bundle state) {
        Intent intent = getIntent();
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            Uri pdf = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            intent.setAction(Intent.ACTION_VIEW).setDataAndType(pdf, intent.getType());
        }
        super.onCreate(state);
    }
}
