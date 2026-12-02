package com.cloimism.domo.notify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;

import android.content.Context;
import android.util.Base64;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class NotifyStoreTest {
    @Test
    public void accountSwitchKeepsHistoryAndQueueInTheirOwnStore() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String firstAccount = UUID.randomUUID().toString();
        String secondAccount = UUID.randomUUID().toString();
        try {
            NotifyStore first = activate(context, firstAccount);
            String deviceId = first.deviceId();
            long now = System.currentTimeMillis();
            first.insertNotification("example.app", "Sample", "First account", null, null, null, "sample", now, now, null);
            first.insertRegistration("sample", "example.app", now, new JSONObject().put("amount", 500));
            NotifyStore.deactivate(context);
            assertNull(NotifyStore.active(context));

            NotifyStore second = activate(context, secondAccount);
            assertFalse(first.isActive());
            assertNotEquals(deviceId, second.deviceId());
            assertEquals(0, second.notifications(null, 10).length());
            assertEquals(0, second.pendingUploads(10).length());
            assertNull(second.pendingPrefill("sample"));

            NotifyStore returned = activate(context, firstAccount);
            assertEquals(deviceId, returned.deviceId());
            assertEquals("First account", returned.notifications(null, 10).getJSONObject(0).getString("text"));
            assertEquals(500, returned.pendingPrefill("sample").getInt("amount"));
        } finally {
            NotifyStore.deactivate(context);
        }
    }

    private static NotifyStore activate(Context context, String accountId) throws Exception {
        String claims = new JSONObject().put("sub", accountId).put("exp", System.currentTimeMillis() / 1000 + 300).toString();
        String encoded = Base64.encodeToString(claims.getBytes(StandardCharsets.UTF_8), Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        return NotifyStore.activate(context, accountId, "https://example.com", "fixture." + encoded + ".fixture");
    }
}
